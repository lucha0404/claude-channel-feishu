import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createDeliveryStore } from './delivery-store.ts'
import { deliverNotification } from './delivery-pipeline.ts'

const T0 = Date.parse('2026-07-22T00:00:00.000Z')

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'feishu-delivery-test-'))
  return {
    dbFile: join(dir, 'delivery.sqlite'),
  }
}

describe('durable delivery ledger', () => {
  test('only configured chats can be added to the store', () => {
    const store = createDeliveryStore({ ...scratch(), allowedChatIds: ['oc_group'] })
    expect(() => store.ensureChat('oc_other', 'p2p', T0)).toThrow('outside the allowed list')
    expect(store.listChats()).toEqual([])
    store.close()
  })

  test('a message remains pending across restart until the application acknowledges it', async () => {
    const paths = scratch()
    const message = {
      messageId: 'om_pending',
      chatId: 'oc_group',
      chatType: 'group',
      tsMs: T0 + 10_000,
      eventJson: '{"message_id":"om_pending"}',
    }

    const first = createDeliveryStore({ ...paths, allowedChatIds: ['oc_group'], now: () => T0 })
    first.recordPending(message)
    await expect(deliverNotification({
      store: first,
      message,
      notify: async () => { throw new Error('channel closed') },
    })).rejects.toThrow('channel closed')
    expect(first.isDelivered(message.messageId)).toBe(false)
    first.close()

    const restarted = createDeliveryStore({ ...paths, allowedChatIds: ['oc_group'], now: () => T0 + 60_000 })
    expect(restarted.listDuePending(10).map(row => row.messageId)).toEqual(['om_pending'])

    await deliverNotification({
      store: restarted,
      message,
      notify: async () => {},
    })
    expect(restarted.isDelivered(message.messageId)).toBe(false)
    expect(restarted.listDuePending(10)).toEqual([])
    restarted.close()

    const nextRuntime = createDeliveryStore({ ...paths, allowedChatIds: ['oc_group'], now: () => T0 + 120_000 })
    expect(nextRuntime.listDuePending(10)).toEqual([])
    expect(nextRuntime.requeueAwaitingAcks()).toBe(1)
    expect(nextRuntime.listDuePending(10).map(row => row.messageId)).toEqual(['om_pending'])
    nextRuntime.markDelivered(message)
    expect(nextRuntime.isDelivered(message.messageId)).toBe(true)
    nextRuntime.close()
  })

  test('an older failed message keeps backfill anchored before it', () => {
    const paths = scratch()
    const store = createDeliveryStore({ ...paths, allowedChatIds: ['oc_group'], now: () => T0 })
    store.ensureChat('oc_group', 'group', T0)
    store.recordPending({
      messageId: 'om_failed_old',
      chatId: 'oc_group',
      chatType: 'group',
      tsMs: T0 + 10_000,
      eventJson: '{}',
    })
    store.markDelivered({
      messageId: 'om_new_done',
      chatId: 'oc_group',
      chatType: 'group',
      tsMs: T0 + 90_000,
      eventJson: '{}',
    })

    expect(store.getBackfillStartMs('oc_group', 120_000)).toBe(T0 - 110_000)
    store.close()
  })

  test('failed delivery retries with persisted attempt count and due time', () => {
    const paths = scratch()
    const store = createDeliveryStore({ ...paths, allowedChatIds: ['oc_group'], now: () => T0 })
    store.recordPending({
      messageId: 'om_retry',
      chatId: 'oc_group',
      chatType: 'group',
      tsMs: T0,
      eventJson: '{}',
    })
    store.markFailed('om_retry', 'media timeout', T0 + 30_000)

    expect(store.listDuePending(10)).toEqual([])
    const row = store.get('om_retry')
    expect(row?.status).toBe('pending')
    expect(row?.attempts).toBe(1)
    expect(row?.lastError).toBe('media timeout')

    store.close()
    const due = createDeliveryStore({ ...paths, allowedChatIds: ['oc_group'], now: () => T0 + 31_000 })
    expect(due.listDuePending(10).map(item => item.messageId)).toEqual(['om_retry'])
    due.close()
  })

  test('two instances observe the same delivered state through SQLite', () => {
    const paths = scratch()
    const a = createDeliveryStore({ ...paths, allowedChatIds: ['oc_group'], now: () => T0 })
    const b = createDeliveryStore({ ...paths, allowedChatIds: ['oc_group'], now: () => T0 })
    a.recordPending({
      messageId: 'om_shared',
      chatId: 'oc_group',
      chatType: 'group',
      tsMs: T0,
      eventJson: '{}',
    })
    b.markDelivered({
      messageId: 'om_shared',
      chatId: 'oc_group',
      chatType: 'group',
      tsMs: T0,
      eventJson: '{}',
    })
    expect(a.isDelivered('om_shared')).toBe(true)
    a.close()
    b.close()
  })

  test('allows exactly one live channel runtime to own the shared state database', () => {
    const paths = scratch()
    const a = createDeliveryStore({ ...paths, allowedChatIds: ['oc_group'], now: () => T0 })
    const b = createDeliveryStore({ ...paths, allowedChatIds: ['oc_group'], now: () => T0 })

    expect(a.acquireRuntimeLease('runtime-a', 60_000)).toBe(true)
    expect(b.acquireRuntimeLease('runtime-b', 60_000)).toBe(false)
    expect(a.refreshRuntimeLease('runtime-a')).toBe(true)
    a.releaseRuntimeLease('runtime-a')
    expect(b.acquireRuntimeLease('runtime-b', 60_000)).toBe(true)

    a.close()
    b.close()
  })

  test('stale lease takeover cannot be released or refreshed by the old owner', () => {
    const paths = scratch()
    let clock = T0
    const a = createDeliveryStore({ ...paths, allowedChatIds: ['oc_group'], now: () => clock })
    const b = createDeliveryStore({ ...paths, allowedChatIds: ['oc_group'], now: () => clock })

    expect(a.acquireRuntimeLease('runtime-a', 30_000)).toBe(true)
    clock += 30_001
    expect(b.acquireRuntimeLease('runtime-b', 30_000)).toBe(true)
    expect(a.refreshRuntimeLease('runtime-a')).toBe(false)
    a.releaseRuntimeLease('runtime-a')
    expect(b.refreshRuntimeLease('runtime-b')).toBe(true)

    a.close()
    b.close()
  })

  test('a later complete event replaces an earlier pending placeholder', () => {
    const paths = scratch()
    const store = createDeliveryStore({ ...paths, allowedChatIds: ['oc_group'], now: () => T0 })
    store.recordPending({
      messageId: 'om_enriched', chatId: 'oc_group', chatType: 'p2p', tsMs: 0, eventJson: '{}',
    })
    store.recordPending({
      messageId: 'om_enriched', chatId: 'oc_group', chatType: 'group', tsMs: T0,
      eventJson: '{"message_id":"om_enriched","content":"full"}',
    })

    expect(store.get('om_enriched')).toMatchObject({
      chatType: 'group', tsMs: T0,
      eventJson: '{"message_id":"om_enriched","content":"full"}',
    })
    store.close()
  })
})
