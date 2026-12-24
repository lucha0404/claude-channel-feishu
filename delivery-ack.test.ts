import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { acknowledgeMessages } from './delivery-ack.ts'
import { createDeliveryStore } from './delivery-store.ts'

describe('application delivery acknowledgment', () => {
  test('acks known pending ids idempotently and reports unknown ids', () => {
    const dir = mkdtempSync(join(tmpdir(), 'feishu-ack-test-'))
    const store = createDeliveryStore({
      dbFile: join(dir, 'delivery.sqlite'), allowedChatIds: ['oc_group'],
    })
    store.recordPending({
      messageId: 'om_pending', chatId: 'oc_group', chatType: 'group', tsMs: 1,
      eventJson: '{"message_id":"om_pending"}',
    })

    expect(acknowledgeMessages(store, ['om_pending', 'om_missing'])).toEqual({
      acknowledged: ['om_pending'], alreadyComplete: [], missing: ['om_missing'],
    })
    expect(store.isDelivered('om_pending')).toBe(true)
    expect(acknowledgeMessages(store, ['om_pending'])).toEqual({
      acknowledged: [], alreadyComplete: ['om_pending'], missing: [],
    })
    store.close()
  })
})
