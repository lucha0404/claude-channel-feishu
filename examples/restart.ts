import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acknowledgeMessages } from '../delivery-ack.ts'
import { createInboundRuntime } from '../channel-runtime.ts'
import { createDeliveryStore } from '../delivery-store.ts'

// Simulate a private chat locally. Each session opens the same temporary database.
const dir = mkdtempSync(join(tmpdir(), 'feishu-restart-'))
const chat = 'oc_demo'
const sender = 'ou_demo'
const event = JSON.stringify({
  type: 'im.message.receive_v1', chat_id: chat, chat_type: 'p2p',
  sender_type: 'user', sender_id: sender, message_id: 'om_demo',
  message_type: 'text', content: 'ping', create_time: String(Date.now()),
})

async function session(label: string, confirm: boolean) {
  const store = createDeliveryStore({ dbFile: join(dir, 'delivery.sqlite'), allowedChatIds: [chat] })
  const received: string[] = []
  const runtime = createInboundRuntime({
    store, allowedChatIds: [chat], senderAllowed: id => id === sender,
    fetchMessage: async () => ({ resources: [], messageType: 'text' }),
    isRecalled: async () => false,
    notify: async ({ content, meta }) => {
      assert.equal(content, 'ping')
      received.push(meta.message_id)
    },
    debounceMs: 0, maxHoldMs: 0,
  })
  try {
    store.requeueAwaitingAcks()
    if (confirm) await runtime.retryDue()
    else await runtime.acceptLine(event)
    if (confirm) assert.deepEqual(acknowledgeMessages(store, received).acknowledged, ['om_demo'])
    const status = store.get('om_demo')?.status
    console.log(`${label}: ${received.length} notification(s), ${status}`)
    return [received, status]
  } finally {
    runtime.close()
    store.close()
  }
}

try {
  assert.deepEqual(await session('First session', false), [['om_demo'], 'pending'])
  assert.deepEqual(await session('Restart and acknowledge', true), [['om_demo'], 'delivered'])
  assert.deepEqual(await session('Restart again', false), [[], 'delivered'])
} finally {
  rmSync(dir, { recursive: true, force: true })
}
