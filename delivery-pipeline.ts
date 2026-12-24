import type { DeliveryMessage, DeliveryStore } from './delivery-store.ts'

export async function deliverNotification(opts: {
  store: DeliveryStore
  message: DeliveryMessage
  notify: () => Promise<void>
}): Promise<void> {
  await opts.notify()
  // MCP transport acceptance only proves that bytes reached the Claude client.
  // Keep the row pending until the agent explicitly acknowledges completion.
  opts.store.markAwaitingAck(opts.message.messageId)
}
