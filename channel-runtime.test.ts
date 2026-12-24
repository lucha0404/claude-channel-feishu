import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createInboundRuntime } from './channel-runtime.ts'
import { createDeliveryStore } from './delivery-store.ts'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

const GROUP = 'oc_group'
const DM = 'oc_user_dm'
const NOW = Date.parse('2026-07-22T01:00:00.000Z')

function event(overrides: Record<string, unknown> = {}) {
  return {
    type: 'im.message.receive_v1',
    event_id: 'evt_1',
    message_id: 'om_1',
    chat_id: GROUP,
    chat_type: 'group',
    sender_id: 'ou_user',
    content: '问题描述',
    create_time: String(NOW),
    ...overrides,
  }
}

function harness(opts: {
  notify?: (params: any) => Promise<void>
  fetchMessage?: (messageId: string) => Promise<any>
  onRepeatedFailure?: (message: any, error: string, attempts: number) => Promise<void>
  allowedChatIds?: string[]
  debounceMs?: number
  now?: () => number
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'feishu-runtime-test-'))
  const store = createDeliveryStore({
    dbFile: join(dir, 'delivery.sqlite'),
    allowedChatIds: opts.allowedChatIds ?? [GROUP, DM],
    now: opts.now ?? (() => NOW),
  })
  const notifications: any[] = []
  const runtime = createInboundRuntime({
    store,
    allowedChatIds: opts.allowedChatIds ?? [GROUP, DM],
    sourceRoutes: { [GROUP]: 'group', [DM]: 'p2p' },
    senderAllowed: senderId => senderId === 'ou_user',
    fetchMessage: opts.fetchMessage ?? (async () => ({ resources: [] })),
    isRecalled: async () => false,
    notify: opts.notify ?? (async params => { notifications.push(params) }),
    onRepeatedFailure: opts.onRepeatedFailure,
    now: opts.now ?? (() => NOW),
    debounceMs: opts.debounceMs ?? 0,
    maxHoldMs: Math.max(1, opts.debounceMs ?? 1),
    log: () => {},
  })
  return { runtime, store, notifications }
}

describe('Feishu inbound runtime', () => {
  test('records pending before media fetch and stays pending until application ack', async () => {
    let observedPending = false
    const h = harness({
      fetchMessage: async messageId => {
        observedPending = h.store.get(messageId)?.status === 'pending'
        return { resources: [{ type: 'image', local_path: '/inbox/a.jpg' }] }
      },
    })

    await h.runtime.acceptLine(JSON.stringify(event()))

    expect(observedPending).toBe(true)
    expect(h.notifications[0].meta.image_path).toBe('/inbox/a.jpg')
    expect(h.store.get('om_1')?.status).toBe('pending')
    expect(h.store.get('om_1')?.nextRetryMs).toBeGreaterThan(NOW)
    h.runtime.close()
    h.store.close()
  })

  test('media timeout keeps the whole message pending for retry', async () => {
    const h = harness({ fetchMessage: async () => { throw new Error('media timeout') } })

    await h.runtime.acceptLine(JSON.stringify(event()))

    const row = h.store.get('om_1')
    expect(row?.status).toBe('pending')
    expect(row?.attempts).toBe(1)
    expect(h.notifications).toEqual([])
    h.runtime.close()
    h.store.close()
  })

  test('surfaces every downloaded resource instead of dropping the third item', async () => {
    const h = harness({
      fetchMessage: async () => ({
        messageType: 'post',
        resources: [
          { type: 'image', local_path: '/inbox/a.jpg' },
          { type: 'image', local_path: '/inbox/b.jpg' },
          { type: 'file', local_path: '/inbox/c.pdf', size_bytes: 42 },
        ],
      }),
    })

    await h.runtime.acceptLine(JSON.stringify(event({ message_type: 'post' })))

    const meta = h.notifications[0].meta
    expect(meta.media_count).toBe('3')
    expect([meta.media_1_path, meta.media_2_path, meta.media_3_path]).toEqual([
      '/inbox/a.jpg', '/inbox/b.jpg', '/inbox/c.pdf',
    ])
    expect(meta.image_path).toBe('/inbox/a.jpg')
    expect(meta.attachment_path).toBe('/inbox/c.pdf')
    expect(h.store.get('om_1')?.status).toBe('pending')
    h.runtime.close()
    h.store.close()
  })

  test('keeps a media event pending when lark returns no downloaded resource', async () => {
    const h = harness({
      fetchMessage: async () => ({ messageType: 'image', resources: [] }),
    })

    await h.runtime.acceptLine(JSON.stringify(event({ message_type: 'image' })))

    expect(h.notifications).toEqual([])
    expect(h.store.get('om_1')).toMatchObject({ status: 'pending', attempts: 1 })
    h.runtime.close()
    h.store.close()
  })

  test('preserves audio semantics when lark stores the downloaded resource as a file', async () => {
    const h = harness({
      fetchMessage: async () => ({
        messageType: 'audio',
        resources: [{ type: 'file', local_path: '/inbox/voice.opus' }],
      }),
    })

    await h.runtime.acceptLine(JSON.stringify(event({ message_type: 'audio' })))

    expect(h.notifications[0].meta.media_1_kind).toBe('audio')
    h.runtime.close()
    h.store.close()
  })

  test('retries a failed third-attempt alert until one alert succeeds', async () => {
    let clock = NOW
    let alertCalls = 0
    const h = harness({
      now: () => clock,
      fetchMessage: async () => { throw new Error('download unavailable') },
      onRepeatedFailure: async () => {
        alertCalls++
        if (alertCalls === 1) throw new Error('alert API unavailable')
      },
    })

    await h.runtime.acceptLine(JSON.stringify(event()))
    for (let attempt = 2; attempt <= 4; attempt++) {
      clock += 600_000
      await h.runtime.retryDue(10)
    }

    expect(h.store.get('om_1')?.attempts).toBe(4)
    expect(alertCalls).toBe(2)
    h.runtime.close()
    h.store.close()
  })

  test('rejects unknown chats, bots and senders before persistence', async () => {
    const h = harness()

    await h.runtime.acceptLine(JSON.stringify(event({ chat_id: 'oc_other_group' })))
    await h.runtime.acceptLine(JSON.stringify(event({ sender_id: 'ou_other' })))
    await h.runtime.acceptLine(JSON.stringify(event({ sender_type: 'bot' })))

    expect(h.store.get('om_1')).toBeUndefined()
    expect(h.notifications).toEqual([])
    h.runtime.close()
    h.store.close()
  })

  test('deduplicates a concurrent live event by message_id', async () => {
    let releases!: () => void
    const gate = new Promise<void>(resolve => { releases = resolve })
    let fetches = 0
    const h = harness({
      fetchMessage: async () => {
        fetches++
        await gate
        return { resources: [] }
      },
    })

    const first = h.runtime.acceptLine(JSON.stringify(event()))
    const second = h.runtime.acceptLine(JSON.stringify(event({ event_id: 'evt_2' })))
    releases()
    await Promise.all([first, second])

    expect(fetches).toBe(1)
    expect(h.notifications).toHaveLength(1)
    h.runtime.close()
    h.store.close()
  })

  test('replays persisted group and DM messages in timestamp order', async () => {
    const h = harness()
    h.store.recordPending({
      messageId: 'om_dm', chatId: DM, chatType: 'p2p', tsMs: NOW - 2,
      eventJson: JSON.stringify(event({ message_id: 'om_dm', chat_id: DM, chat_type: 'p2p', create_time: String(NOW - 2) })),
    })
    h.store.recordPending({
      messageId: 'om_group', chatId: GROUP, chatType: 'group', tsMs: NOW - 1,
      eventJson: JSON.stringify(event({ message_id: 'om_group', event_id: 'evt_2', create_time: String(NOW - 1) })),
    })

    await h.runtime.retryDue(10)

    expect(h.notifications.map(n => n.meta.message_id)).toEqual(['om_dm', 'om_group'])
    expect(h.notifications.map(n => n.meta.source_route)).toEqual(['p2p', 'group'])
    h.runtime.close()
    h.store.close()
  })

  test('writes to a real MCP transport but waits for an explicit application ack', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const received: any[] = []
    clientTransport.onmessage = message => { received.push(message) }
    await clientTransport.start()
    const mcp = new Server({ name: 'test-feishu', version: '1.0.0' }, { capabilities: {} })
    await mcp.connect(serverTransport)
    const h = harness({
      notify: params => mcp.notification({ method: 'notifications/claude/channel', params }),
    })

    await h.runtime.acceptLine(JSON.stringify(event()))

    expect(received.some(message =>
      message.method === 'notifications/claude/channel' && message.params?.meta?.message_id === 'om_1',
    )).toBe(true)
    expect(h.store.get('om_1')?.status).toBe('pending')
    h.runtime.close()
    h.store.close()
    await mcp.close()
  })

  test('closing during the quiet window leaves the message durable pending', async () => {
    const h = harness({ debounceMs: 60_000 })

    await h.runtime.acceptLine(JSON.stringify(event()))
    h.runtime.close()

    expect(h.notifications).toEqual([])
    expect(h.store.get('om_1')?.status).toBe('pending')
    h.store.close()
  })
})
