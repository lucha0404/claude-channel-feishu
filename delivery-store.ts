import { Database } from 'bun:sqlite'

export type DeliveryMessage = {
  messageId: string
  chatId: string
  chatType: string
  tsMs: number
  eventJson: string
}

export type DeliveryRow = DeliveryMessage & {
  status: 'pending' | 'delivered' | 'recalled'
  attempts: number
  nextRetryMs: number
  lastError: string
}

export type DeliveryStore = {
  ensureChat(chatId: string, chatType: string, cursorMs: number): void
  listChats(): Array<{ chatId: string; chatType: string; cursorMs: number }>
  getBackfillStartMs(chatId: string, overlapMs: number): number | undefined
  recordPending(message: DeliveryMessage): void
  markDelivered(message: DeliveryMessage): void
  markRecalled(message: DeliveryMessage): void
  markAwaitingAck(messageId: string): void
  requeueAwaitingAcks(): number
  markFailed(messageId: string, error: string, nextRetryMs: number): void
  isDelivered(messageId: string): boolean
  listDuePending(limit: number): DeliveryRow[]
  get(messageId: string): DeliveryRow | undefined
  acquireRuntimeLease(ownerId: string, staleAfterMs: number): boolean
  refreshRuntimeLease(ownerId: string): boolean
  releaseRuntimeLease(ownerId: string): void
  close(): void
}

type SqlDeliveryRow = {
  message_id: string
  chat_id: string
  chat_type: string
  message_ts_ms: number
  event_json: string
  status: DeliveryRow['status']
  attempts: number
  next_retry_ms: number
  last_error: string
}

function asDeliveryRow(row: SqlDeliveryRow | null): DeliveryRow | undefined {
  if (!row) return undefined
  return {
    messageId: row.message_id,
    chatId: row.chat_id,
    chatType: row.chat_type,
    tsMs: row.message_ts_ms,
    eventJson: row.event_json,
    status: row.status,
    attempts: row.attempts,
    nextRetryMs: row.next_retry_ms,
    lastError: row.last_error,
  }
}

export function createDeliveryStore(opts: {
  dbFile: string
  allowedChatIds: string[]
  now?: () => number
}): DeliveryStore {
  const now = opts.now ?? Date.now
  const allowedChatIds = new Set(opts.allowedChatIds.filter(Boolean))
  const db = new Database(opts.dbFile, { create: true, strict: true })

  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = FULL')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec(`
    CREATE TABLE IF NOT EXISTS chats (
      chat_id TEXT PRIMARY KEY,
      chat_type TEXT NOT NULL,
      cursor_ts_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS deliveries (
      message_id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      chat_type TEXT NOT NULL,
      message_ts_ms INTEGER NOT NULL,
      event_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'recalled')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_retry_ms INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      completed_at_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS deliveries_due_idx
      ON deliveries(status, next_retry_ms, message_ts_ms);
    CREATE INDEX IF NOT EXISTS deliveries_chat_idx
      ON deliveries(chat_id, status, message_ts_ms);
    CREATE TABLE IF NOT EXISTS runtime_lease (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      owner_id TEXT NOT NULL,
      heartbeat_ms INTEGER NOT NULL
    );
  `)

  const ensureAllowed = (chatId: string): void => {
    if (!allowedChatIds.has(chatId)) {
      throw new Error(`chat is outside the allowed list: ${chatId}`)
    }
  }

  const ensureChat = (chatId: string, chatType: string, cursorMs: number): void => {
    ensureAllowed(chatId)
    db.query(`
      INSERT INTO chats(chat_id, chat_type, cursor_ts_ms)
      VALUES ($chatId, $chatType, $cursorMs)
      ON CONFLICT(chat_id) DO UPDATE SET
        chat_type = excluded.chat_type,
        cursor_ts_ms = MAX(chats.cursor_ts_ms, excluded.cursor_ts_ms)
    `).run({ chatId, chatType: chatType || 'p2p', cursorMs: Math.max(0, cursorMs || 0) })
  }

  const complete = db.transaction((message: DeliveryMessage, status: 'delivered' | 'recalled') => {
    ensureAllowed(message.chatId)
    db.query(`
      INSERT INTO deliveries(
        message_id, chat_id, chat_type, message_ts_ms, event_json,
        status, attempts, next_retry_ms, last_error, completed_at_ms
      ) VALUES (
        $messageId, $chatId, $chatType, $tsMs, $eventJson,
        $status, 0, 0, '', $completedAt
      )
      ON CONFLICT(message_id) DO UPDATE SET
        chat_id = excluded.chat_id,
        chat_type = excluded.chat_type,
        message_ts_ms = excluded.message_ts_ms,
        event_json = excluded.event_json,
        status = excluded.status,
        next_retry_ms = 0,
        last_error = '',
        completed_at_ms = excluded.completed_at_ms
    `).run({
      messageId: message.messageId,
      chatId: message.chatId,
      chatType: message.chatType || 'p2p',
      tsMs: Math.max(0, message.tsMs || 0),
      eventJson: message.eventJson,
      status,
      completedAt: now(),
    })
    ensureChat(message.chatId, message.chatType, message.tsMs)
  })

  const store: DeliveryStore = {
    ensureChat,
    listChats: () => db.query(`
      SELECT chat_id, chat_type, cursor_ts_ms
      FROM chats
      ORDER BY chat_id
    `).all().map((row: any) => ({
      chatId: String(row.chat_id),
      chatType: String(row.chat_type),
      cursorMs: Number(row.cursor_ts_ms),
    })),
    getBackfillStartMs: (chatId, overlapMs) => {
      ensureAllowed(chatId)
      const row = db.query(`
        SELECT MIN(anchor_ms) AS anchor_ms
        FROM (
          SELECT cursor_ts_ms AS anchor_ms FROM chats WHERE chat_id = $chatId
          UNION ALL
          SELECT MIN(message_ts_ms) AS anchor_ms
          FROM deliveries
          WHERE chat_id = $chatId AND status = 'pending'
        )
        WHERE anchor_ms IS NOT NULL
      `).get({ chatId }) as { anchor_ms?: number | null } | null
      if (row?.anchor_ms == null) return undefined
      return Math.max(0, Number(row.anchor_ms) - Math.max(0, overlapMs))
    },
    recordPending: message => {
      ensureAllowed(message.chatId)
      db.query(`
        INSERT INTO deliveries(
          message_id, chat_id, chat_type, message_ts_ms, event_json,
          status, attempts, next_retry_ms, last_error
        ) VALUES (
          $messageId, $chatId, $chatType, $tsMs, $eventJson,
          'pending', 0, 0, ''
        )
        ON CONFLICT(message_id) DO UPDATE SET
          chat_id = CASE WHEN deliveries.status = 'pending' THEN excluded.chat_id ELSE deliveries.chat_id END,
          chat_type = CASE WHEN deliveries.status = 'pending' THEN excluded.chat_type ELSE deliveries.chat_type END,
          message_ts_ms = CASE WHEN deliveries.status = 'pending' THEN excluded.message_ts_ms ELSE deliveries.message_ts_ms END,
          event_json = CASE
            WHEN deliveries.status = 'pending' THEN excluded.event_json
            ELSE deliveries.event_json
          END
      `).run({
        messageId: message.messageId,
        chatId: message.chatId,
        chatType: message.chatType || 'p2p',
        tsMs: Math.max(0, message.tsMs || 0),
        eventJson: message.eventJson,
      })
      const exists = db.query('SELECT 1 AS ok FROM chats WHERE chat_id = $chatId').get({ chatId: message.chatId })
      if (!exists) ensureChat(message.chatId, message.chatType, message.tsMs)
    },
    markDelivered: message => complete(message, 'delivered'),
    markRecalled: message => complete(message, 'recalled'),
    markAwaitingAck: messageId => {
      db.query(`
        UPDATE deliveries
        SET next_retry_ms = $nextRetryMs,
            last_error = 'awaiting application ack'
        WHERE message_id = $messageId AND status = 'pending'
      `).run({ messageId, nextRetryMs: Number.MAX_SAFE_INTEGER })
    },
    requeueAwaitingAcks: () => db.query(`
      UPDATE deliveries
      SET next_retry_ms = 0
      WHERE status = 'pending' AND last_error = 'awaiting application ack'
    `).run().changes,
    markFailed: (messageId, error, nextRetryMs) => {
      db.query(`
        UPDATE deliveries
        SET attempts = attempts + 1,
            next_retry_ms = $nextRetryMs,
            last_error = $error
        WHERE message_id = $messageId AND status = 'pending'
      `).run({
        messageId,
        nextRetryMs: Math.max(0, nextRetryMs),
        error: error.slice(0, 1000),
      })
    },
    isDelivered: messageId => {
      const row = db.query(`
        SELECT status FROM deliveries WHERE message_id = $messageId
      `).get({ messageId }) as { status?: string } | null
      return row?.status === 'delivered' || row?.status === 'recalled'
    },
    listDuePending: limit => db.query(`
      SELECT message_id, chat_id, chat_type, message_ts_ms, event_json,
             status, attempts, next_retry_ms, last_error
      FROM deliveries
      WHERE status = 'pending' AND next_retry_ms <= $now
      ORDER BY message_ts_ms, message_id
      LIMIT $limit
    `).all({ now: now(), limit: Math.max(1, Math.min(1000, limit)) })
      .map((row: any) => asDeliveryRow(row as SqlDeliveryRow)!),
    get: messageId => asDeliveryRow(db.query(`
      SELECT message_id, chat_id, chat_type, message_ts_ms, event_json,
             status, attempts, next_retry_ms, last_error
      FROM deliveries WHERE message_id = $messageId
    `).get({ messageId }) as SqlDeliveryRow | null),
    acquireRuntimeLease: (ownerId, staleAfterMs) => {
      if (!ownerId) throw new Error('runtime lease ownerId is required')
      const nowMs = now()
      const result = db.query(`
        INSERT INTO runtime_lease(singleton, owner_id, heartbeat_ms)
        VALUES (1, $ownerId, $nowMs)
        ON CONFLICT(singleton) DO UPDATE SET
          owner_id = excluded.owner_id,
          heartbeat_ms = excluded.heartbeat_ms
        WHERE runtime_lease.owner_id = $ownerId
           OR runtime_lease.heartbeat_ms <= $staleBeforeMs
      `).run({ ownerId, nowMs, staleBeforeMs: nowMs - Math.max(1, staleAfterMs) })
      return result.changes === 1
    },
    refreshRuntimeLease: ownerId => db.query(`
      UPDATE runtime_lease
      SET heartbeat_ms = $nowMs
      WHERE singleton = 1 AND owner_id = $ownerId
    `).run({ ownerId, nowMs: now() }).changes === 1,
    releaseRuntimeLease: ownerId => {
      db.query(`
        DELETE FROM runtime_lease
        WHERE singleton = 1 AND owner_id = $ownerId
      `).run({ ownerId })
    },
    close: () => db.close(false),
  }

  return store
}
