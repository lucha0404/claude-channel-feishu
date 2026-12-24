import type { DeliveryMessage, DeliveryStore } from './delivery-store.ts'
import { deliverNotification } from './delivery-pipeline.ts'

const EVENT_KEY = 'im.message.receive_v1'

type MessageDetails = {
  resources: any[]
  messageType?: string
  replyTo?: string
  text?: string
}

type BufferedMessage = {
  message: DeliveryMessage
  event: any
}

export type InboundRuntime = {
  acceptLine(line: string): Promise<void>
  retryDue(limit?: number): Promise<number>
  close(): void
}

export function createInboundRuntime(opts: {
  store: DeliveryStore
  allowedChatIds: string[]
  sourceRoutes?: Record<string, string>
  senderAllowed: (senderId: string) => boolean
  fetchMessage: (messageId: string) => Promise<MessageDetails>
  isRecalled: (messageId: string) => Promise<boolean>
  notify: (params: any) => Promise<void>
  onRepeatedFailure?: (message: DeliveryMessage, error: string, attempts: number) => Promise<void>
  log?: (line: string) => void
  now?: () => number
  debounceMs: number
  maxHoldMs: number
}): InboundRuntime {
  const allowedChatIds = new Set(opts.allowedChatIds.filter(Boolean))
  const log = opts.log ?? (() => {})
  const now = opts.now ?? Date.now
  const inFlight = new Set<string>()
  const queuedIds = new Set<string>()
  const alertedIds = new Set<string>()
  const buffers = new Map<string, {
    items: BufferedMessage[]
    timer: ReturnType<typeof setTimeout>
    firstAt: number
  }>()
  let deliveryChain: Promise<void> = Promise.resolve()
  let closed = false

  const timestampMs = (event: any): number => {
    const raw = Number(event?.create_time || event?.timestamp || 0)
    return Number.isFinite(raw) && raw > 0 ? (raw < 1e12 ? raw * 1000 : raw) : now()
  }

  const asMessage = (event: any, raw: string): DeliveryMessage | undefined => {
    if (!event || event.type !== EVENT_KEY || event.sender_type === 'bot') return undefined
    const messageId = String(event.message_id ?? '')
    const chatId = String(event.chat_id ?? '')
    const senderId = String(event.sender_id ?? '')
    if (!messageId || !chatId || !senderId) return undefined
    if (!allowedChatIds.has(chatId)) return undefined
    if (opts.sourceRoutes?.[chatId] && opts.sourceRoutes[chatId] !== event.chat_type) return undefined
    if (!opts.senderAllowed(senderId)) return undefined
    return {
      messageId,
      chatId,
      chatType: String(event.chat_type ?? 'p2p'),
      tsMs: timestampMs(event),
      eventJson: raw,
    }
  }

  const retryDelayMs = (attempts: number): number =>
    Math.min(300_000, 5_000 * (2 ** Math.min(6, Math.max(0, attempts))))

  const recordFailure = async (message: DeliveryMessage, error: unknown): Promise<void> => {
    const errorText = error instanceof Error ? error.message : String(error)
    const attempts = opts.store.get(message.messageId)?.attempts ?? 0
    opts.store.markFailed(message.messageId, errorText, now() + retryDelayMs(attempts))
    const after = attempts + 1
    log(`feishu channel: message ${message.messageId} remains pending after attempt ${after}: ${errorText}\n`)
    if (after >= 3 && !alertedIds.has(message.messageId) && opts.onRepeatedFailure) {
      alertedIds.add(message.messageId)
      try { await opts.onRepeatedFailure(message, errorText, after) } catch (alertError) {
        alertedIds.delete(message.messageId)
        log(`feishu channel: delivery alert failed for ${message.messageId}: ${alertError}\n`)
      }
    }
  }

  const deliverOne = async (entry: BufferedMessage): Promise<void> => {
    const { message, event } = entry
    if (closed || opts.store.isDelivered(message.messageId) || inFlight.has(message.messageId)) return
    inFlight.add(message.messageId)
    try {
      if (await opts.isRecalled(message.messageId)) {
        opts.store.markRecalled(message)
        return
      }

      let quotedText: string | undefined
      let replyToId: string | undefined
      const media: Array<{ resource: any; kind: string; origin: 'message' | 'quoted' }> = []
      const resourceRequiredTypes = new Set(['image', 'file', 'audio', 'media', 'video'])
      const takeResources = (
        details: MessageDetails,
        fallbackType: string,
        origin: 'message' | 'quoted',
      ) => {
        const messageType = String(details.messageType || fallbackType || '').toLowerCase()
        const rows = Array.isArray(details.resources) ? details.resources : []
        if (resourceRequiredTypes.has(messageType) && rows.length === 0) {
          throw new Error(`${messageType} message returned no downloaded resource`)
        }
        for (const resource of rows) {
          if (!resource?.local_path) throw new Error(`${messageType || 'media'} resource has no local_path`)
          const kind = resourceRequiredTypes.has(messageType)
            ? messageType
            : String(resource.type ?? 'file')
          media.push({ resource, kind, origin })
        }
      }

      const details = await opts.fetchMessage(message.messageId)
      takeResources(details, String(event.message_type ?? ''), 'message')
      if (details.replyTo) {
        replyToId = details.replyTo
        const parent = await opts.fetchMessage(details.replyTo)
        takeResources(parent, '', 'quoted')
        if (parent.text) quotedText = parent.text.slice(0, 300)
      }

      const senderId = String(event.sender_id ?? '')
      const mediaMeta: Record<string, string> = {}
      const firstImage = media.find(item => item.kind === 'image')
      const firstAttachment = media.find(item => item.kind !== 'image')
      if (media.length > 0) mediaMeta.media_count = String(media.length)
      media.forEach(({ resource, kind, origin }, index) => {
        const n = index + 1
        mediaMeta[`media_${n}_path`] = String(resource.local_path)
        mediaMeta[`media_${n}_kind`] = kind
        mediaMeta[`media_${n}_origin`] = origin
        if (resource.size_bytes != null) mediaMeta[`media_${n}_size`] = String(resource.size_bytes)
      })
      if (firstImage) mediaMeta.image_path = String(firstImage.resource.local_path)
      if (firstAttachment) {
        mediaMeta.attachment_path = String(firstAttachment.resource.local_path)
        mediaMeta.attachment_kind = firstAttachment.kind
        if (firstAttachment.resource.size_bytes != null) {
          mediaMeta.attachment_size = String(firstAttachment.resource.size_bytes)
        }
      }
      const params = {
        content: String(event.content ?? ''),
        meta: {
          chat_id: message.chatId,
          message_id: message.messageId,
          user: senderId,
          user_id: senderId,
          ts: new Date(message.tsMs).toISOString(),
          chat_type: message.chatType,
          source_route: opts.sourceRoutes?.[message.chatId] ?? message.chatId,
          ...(replyToId ? { reply_to_message_id: replyToId } : {}),
          ...(quotedText ? { quoted_text: quotedText } : {}),
          ...mediaMeta,
        },
      }

      await deliverNotification({
        store: opts.store,
        message,
        notify: () => opts.notify(params),
      })
    } catch (error) {
      await recordFailure(message, error)
    } finally {
      inFlight.delete(message.messageId)
    }
  }

  const scheduleDelivery = (entry: BufferedMessage): Promise<void> => {
    const scheduled = deliveryChain.then(() => deliverOne(entry))
    deliveryChain = scheduled.catch(() => {})
    return scheduled
  }

  const scheduleQueued = async (entry: BufferedMessage): Promise<void> => {
    try {
      await scheduleDelivery(entry)
    } finally {
      queuedIds.delete(entry.message.messageId)
    }
  }

  const flush = (chatId: string): void => {
    const buffer = buffers.get(chatId)
    if (!buffer) return
    clearTimeout(buffer.timer)
    buffers.delete(chatId)
    for (const entry of buffer.items) {
      if (closed) return
      void scheduleQueued(entry)
    }
  }

  const queue = async (entry: BufferedMessage): Promise<void> => {
    if (inFlight.has(entry.message.messageId) || queuedIds.has(entry.message.messageId)) return
    if (opts.debounceMs <= 0) {
      queuedIds.add(entry.message.messageId)
      await scheduleQueued(entry)
      return
    }
    let buffer = buffers.get(entry.message.chatId)
    if (!buffer) {
      buffer = {
        items: [],
        timer: setTimeout(() => flush(entry.message.chatId), opts.debounceMs),
        firstAt: now(),
      }
      buffers.set(entry.message.chatId, buffer)
    }
    buffer.items.push(entry)
    queuedIds.add(entry.message.messageId)
    clearTimeout(buffer.timer)
    const holdLeft = buffer.firstAt + opts.maxHoldMs - now()
    buffer.timer = setTimeout(
      () => flush(entry.message.chatId),
      Math.max(1, Math.min(opts.debounceMs, holdLeft)),
    )
  }

  const acceptRaw = async (raw: string): Promise<void> => {
    if (closed) return
    let event: any
    try { event = JSON.parse(raw) } catch { return }
    const message = asMessage(event, raw)
    if (!message || opts.store.isDelivered(message.messageId)) return
    if (inFlight.has(message.messageId) || queuedIds.has(message.messageId)) return
    const existing = opts.store.get(message.messageId)
    // This synchronous SQLite commit happens before media I/O or MCP delivery.
    // A crash from this point forward therefore produces a retry, never loss.
    opts.store.recordPending(message)
    if (existing?.status === 'pending' && existing.nextRetryMs > now()) return
    await queue({ message, event })
  }

  return {
    acceptLine: acceptRaw,
    retryDue: async (limit = 100) => {
      let attempted = 0
      for (const row of opts.store.listDuePending(limit)) {
        if (closed) break
        if (inFlight.has(row.messageId) || queuedIds.has(row.messageId)) continue
        attempted++
        await acceptRaw(row.eventJson)
      }
      return attempted
    },
    close: () => {
      closed = true
      for (const buffer of buffers.values()) clearTimeout(buffer.timer)
      buffers.clear()
      queuedIds.clear()
    },
  }
}
