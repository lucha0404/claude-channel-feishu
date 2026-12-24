import type { DeliveryStore } from './delivery-store.ts'

export type AcknowledgeResult = {
  acknowledged: string[]
  alreadyComplete: string[]
  missing: string[]
}

export function acknowledgeMessages(store: DeliveryStore, rawIds: unknown[]): AcknowledgeResult {
  const messageIds = [...new Set(rawIds
    .filter((value): value is string => typeof value === 'string')
    .map(value => value.trim())
    .filter(Boolean))].slice(0, 100)
  const result: AcknowledgeResult = { acknowledged: [], alreadyComplete: [], missing: [] }

  for (const messageId of messageIds) {
    const row = store.get(messageId)
    if (!row) {
      result.missing.push(messageId)
    } else if (row.status === 'delivered' || row.status === 'recalled') {
      result.alreadyComplete.push(messageId)
    } else {
      store.markDelivered(row)
      result.acknowledged.push(messageId)
    }
  }

  return result
}
