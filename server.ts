#!/usr/bin/env bun
/**
 * Feishu (飞书 / Lark) channel for Claude Code.
 *
 * Bridges inbound Feishu IM messages into a `--channels` Claude Code session and
 * provides a `reply` tool to send back as the bot. Both directions go through
 * `lark-cli` (already authenticated), so this server holds no Feishu credentials
 * of its own.
 *
 *   inbound  : `lark-cli event consume im.message.receive_v1 --as bot` (NDJSON)
 *   outbound : `lark-cli im +messages-send --as bot --chat-id <id> --text|--markdown`
 *
 * Adapted from the Claude Code Telegram channel. See NOTICE for attribution.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { existsSync, mkdirSync } from 'fs'
import { homedir } from 'os'
import { join, basename, dirname, extname } from 'path'
import { randomUUID } from 'crypto'
import { createDeliveryStore, type DeliveryStore } from './delivery-store.ts'
import { acknowledgeMessages } from './delivery-ack.ts'
import { createInboundRuntime } from './channel-runtime.ts'
import { assertExpectedConsumer, canUseChat, isInboundDutyEnabled, parseChatRoutes, parseSenders } from './runtime-config.ts'
import { collectAllChatMessages } from './backfill-pagination.ts'
import { createMcpInitializationBarrier } from './mcp-ready.ts'

const STATE_DIR = process.env.FEISHU_STATE_DIR || join(homedir(), '.claude', 'channels', 'claude-channel-feishu')
const INBOX_DIR = join(STATE_DIR, 'inbox')
const EVENT_KEY = 'im.message.receive_v1'
const INBOUND_ENABLED = isInboundDutyEnabled(process.env.FEISHU_ENABLE_INBOUND)
const CHAT_ROUTES = INBOUND_ENABLED ? parseChatRoutes(process.env.FEISHU_CHAT_ROUTES ?? '') : {}
const ALLOWED_CHAT_IDS = Object.keys(CHAT_ROUTES)
const SENDERS = INBOUND_ENABLED ? parseSenders(process.env.FEISHU_ALLOWED_SENDERS ?? '') : new Set<string>()
const CHILD_ENV = { ...process.env, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' }

const PROFILE_ARGS = process.env.FEISHU_LARK_PROFILE
  ? ['--profile', process.env.FEISHU_LARK_PROFILE]
  : []

const DEBOUNCE_MS = Math.max(0, Number(process.env.FEISHU_DEBOUNCE_MS ?? '0') || 0)
const MAX_HOLD_MS = Math.max(DEBOUNCE_MS, 180_000)
const LARK = process.env.FEISHU_LARK_BIN || join(
  import.meta.dir, 'node_modules', '@larksuite', 'cli', 'bin', process.platform === 'win32' ? 'lark-cli.exe' : 'lark-cli',
)

async function runLarkJson(args: string[], opts: { cwd?: string; timeoutMs?: number; requireOk?: boolean } = {}): Promise<any> {
  const proc = Bun.spawn([LARK, ...args], {
    stdout: 'pipe', stderr: 'pipe', env: CHILD_ENV, ...(opts.cwd ? { cwd: opts.cwd } : {}),
  })
  const outPromise = new Response(proc.stdout).text()
  const errPromise = new Response(proc.stderr).text()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try { proc.kill() } catch {}
  }, opts.timeoutMs ?? 45_000)
  await proc.exited
  clearTimeout(timer)
  const out = await outPromise
  const err = await errPromise
  if (timedOut) throw new Error(`lark-cli timeout after ${opts.timeoutMs ?? 45_000}ms`)
  if (proc.exitCode !== 0) throw new Error((err || out || `exit ${proc.exitCode}`).trim().slice(0, 1000))
  let parsed: any
  try { parsed = JSON.parse(out) } catch { throw new Error(`lark-cli returned invalid JSON: ${out.slice(0, 300)}`) }
  if (opts.requireOk !== false && parsed?.ok !== true) {
    throw new Error(String(parsed?.error?.message ?? parsed?.error ?? 'lark-cli ok was not true'))
  }
  return parsed
}

// ── MCP server ────────────────────────────────────────────────────────────────

const mcp = new Server(
  { name: 'feishu', version: '0.1.0' },
  {
    capabilities: {
      tools: {},
      experimental: {
        'claude/channel': {},
      },
    },
    instructions: [
      'The sender reads Feishu (飞书), not this session. Anything you want them to see must go through the reply tool — your transcript output never reaches their chat.',
      '',
      'Messages from Feishu arrive as <channel source="feishu" source_route="group|p2p" chat_id="..." message_id="..." user="..." ts="..." chat_type="p2p|group">. source_route is the stable business source while chat_id identifies the concrete conversation; reply with the reply tool and pass an allowed chat_id. Use format:"markdown" for rich text (bold/links/code), otherwise plain text.',
      '',
      'Downloaded media is complete and atomic. media_count is the total; inspect every media_N_path/media_N_kind/media_N_origin attribute (N starts at 1). image_path and attachment_path remain aliases for the first image and first non-image. A quoted parent uses media_N_origin="quoted" and may also carry reply_to_message_id/quoted_text. To send a file back, pass its absolute path in the reply tool\'s files array.',
      '',
      'Delivery is at-least-once. After the requested work reaches a final outcome and every required Feishu reply succeeds, call ack with every completed inbound message_id. Do not ack an interim “收到/正在查” response. If a repeated message_id is already complete, do not repeat the work; acknowledge it. Never ack before the final outcome because an unacknowledged message is retried after a crash.',
      '',
      "Feishu's event stream only surfaces messages as they arrive — there is no history or search tool here. If you need earlier context, ask the user to paste or summarize.",
    ].join('\n'),
  },
)

let deliveryStore: DeliveryStore | undefined

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'reply',
      description:
        'Reply on Feishu as the bot. Pass chat_id from the inbound message. format:"markdown" enables rich text; default is plain text. Optionally attach files (absolute paths) — images send as photos, others as documents, each as a separate message after the text.',
      inputSchema: {
        type: 'object',
        properties: {
          chat_id: { type: 'string', description: 'The chat_id (oc_...) from the inbound <channel> meta.' },
          text: { type: 'string' },
          format: {
            type: 'string',
            enum: ['text', 'markdown'],
            description: "Rendering mode. 'markdown' sends as a rich-text post. Default: 'text'.",
          },
          files: {
            type: 'array',
            items: { type: 'string' },
            description: 'Absolute file paths to attach. Image extensions (.jpg/.jpeg/.png/.gif/.webp) send as photos; everything else as documents.',
          },
        },
        required: ['chat_id', 'text'],
      },
    },
    {
      name: 'ack',
      description:
        'Acknowledge completed inbound Feishu messages. Call only after the final outcome and all required replies have succeeded. Unacknowledged messages remain pending and will be retried.',
      inputSchema: {
        type: 'object',
        properties: {
          message_ids: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 100,
            description: 'Inbound message_id values completed by this outcome.',
          },
        },
        required: ['message_ids'],
      },
    },
  ],
}))

mcp.setRequestHandler(CallToolRequestSchema, async req => {
  if (req.params.name === 'ack') {
    if (!INBOUND_ENABLED || !deliveryStore) {
      return { content: [{ type: 'text', text: 'ack disabled: set FEISHU_ENABLE_INBOUND=1 with explicit chat and sender lists' }], isError: true }
    }
    const args = (req.params.arguments ?? {}) as Record<string, unknown>
    const messageIds = Array.isArray(args.message_ids) ? args.message_ids : []
    const result = acknowledgeMessages(deliveryStore, messageIds)
    return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: result.missing.length > 0 }
  }
  if (req.params.name !== 'reply') {
    return { content: [{ type: 'text', text: `unknown tool: ${req.params.name}` }], isError: true }
  }
  const args = (req.params.arguments ?? {}) as Record<string, unknown>
  const chat_id = String(args.chat_id ?? '')
  const text = String(args.text ?? '')
  const fmt = (args.format as string) === 'markdown' ? '--markdown' : '--text'
  const files = Array.isArray(args.files) ? (args.files as string[]).map(String) : []
  if (!INBOUND_ENABLED) {
    return { content: [{ type: 'text', text: 'reply disabled: set FEISHU_ENABLE_INBOUND=1 with explicit chat and sender lists' }], isError: true }
  }
  if (!chat_id) {
    return { content: [{ type: 'text', text: 'reply failed: chat_id required' }], isError: true }
  }
  if (!canUseChat(CHAT_ROUTES, chat_id)) {
    return { content: [{ type: 'text', text: `reply blocked: chat_id is outside the configured chats (${chat_id})` }], isError: true }
  }

  // One messages-send as the bot. cwd lets us pass a bare filename for
  // --image/--file (lark-cli rejects absolute paths on those flags).
  const send = async (sendArgs: string[], cwd?: string): Promise<string> => {
    const result = await runLarkJson(
      ['im', '+messages-send', '--as', 'bot', '--chat-id', chat_id, ...PROFILE_ARGS, ...sendArgs, '--json'],
      { cwd, timeoutMs: 45_000 },
    )
    const messageId = String(result?.data?.message_id ?? '')
    if (!messageId) throw new Error('lark-cli send succeeded without message_id')
    return messageId
  }

  const IMG_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp'])
  try {
    const ids: string[] = []
    if (text) ids.push(await send([fmt, text]))
    for (const f of files) {
      const flag = IMG_EXTS.has(extname(f).toLowerCase()) ? '--image' : '--file'
      ids.push(await send([flag, basename(f)], dirname(f)))
    }
    if (ids.length === 0) {
      return { content: [{ type: 'text', text: 'reply failed: empty text and no files' }], isError: true }
    }
    const result = ids.length === 1 ? `sent (id: ${ids[0]})` : `sent ${ids.length} parts (ids: ${ids.join(', ')})`
    return { content: [{ type: 'text', text: result }] }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { content: [{ type: 'text', text: `reply failed: ${msg}` }], isError: true }
  }
})

const mcpReady = createMcpInitializationBarrier(mcp)
await mcp.connect(new StdioServerTransport())
await mcpReady.wait()
if (!INBOUND_ENABLED) {
  process.stderr.write('feishu channel: passive in ordinary Claude session; inbound consumer disabled\n')
  await new Promise<void>(resolve => {
    let resolved = false
    const finish = () => {
      if (resolved) return
      resolved = true
      resolve()
    }
    process.stdin.once('end', finish)
    process.stdin.once('close', finish)
    process.once('SIGTERM', finish)
    process.once('SIGINT', finish)
    process.once('SIGHUP', finish)
    if (process.stdin.destroyed || (process.stdin as any).readableEnded) queueMicrotask(finish)
  })
  try { await mcp.close() } catch {}
  process.exit(0)
}
process.stderr.write('feishu channel: MCP client initialized; inbound delivery enabled\n')

if (!existsSync(LARK)) {
  throw new Error('Set FEISHU_LARK_BIN to the native lark-cli path in the original checkout. See README.')
}
const version = await Bun.spawn([LARK, '--version'], { stdout: 'ignore', stderr: 'inherit', env: CHILD_ENV }).exited
if (version !== 0) throw new Error('Cannot start lark-cli. Run bun install --frozen-lockfile first.')
mkdirSync(STATE_DIR, { recursive: true })
mkdirSync(INBOX_DIR, { recursive: true })

// SQLite is the durable hand-off boundary: every accepted event is committed as
// pending before media I/O, and only becomes delivered after the agent reports a
// final outcome and explicitly calls ack. A restart can repeat an unacknowledged event.
const store = createDeliveryStore({
  dbFile: join(STATE_DIR, 'delivery.sqlite'),
  allowedChatIds: ALLOWED_CHAT_IDS,
})
deliveryStore = store
const runtimeOwner = `${process.pid}:${randomUUID()}`
const RUNTIME_LEASE_STALE_MS = 30_000
if (!store.acquireRuntimeLease(runtimeOwner, RUNTIME_LEASE_STALE_MS)) {
  throw new Error('another Feishu channel already owns this state directory')
}
// A transport-accepted message is not repeated into the same live session.
// If that session died before ack, the next runtime makes it due once again.
store.requeueAwaitingAcks()
let leaseReleased = false
const releaseRuntimeLease = (): void => {
  if (leaseReleased) return
  try {
    store.releaseRuntimeLease(runtimeOwner)
    leaseReleased = true
  } catch {}
}
process.on('exit', releaseRuntimeLease)
const leaseTimer = setInterval(() => {
  if (store.refreshRuntimeLease(runtimeOwner)) return
  process.stderr.write('feishu channel: runtime lease lost; exiting to prevent duplicate delivery\n')
  process.exit(1)
}, 5_000)
leaseTimer.unref()

// ── inbound: consume Feishu events, gate, deliver ─────────────────────────────

// Pull the raw message and let lark-cli download every embedded resource into
// INBOX_DIR/lark-im-resources/. Returns resource rows ({key, local_path, type,
// ...}) — local_path is an absolute path Claude can Read directly — plus the
// quoted-parent message id (reply_to) and the rendered text content. The event
// itself carries neither file_keys nor reply linkage, so this fetch is required.
async function fetchMessage(
  messageId: string,
): Promise<{ resources: any[]; messageType?: string; replyTo?: string; text?: string }> {
  const result = await runLarkJson(
    ['im', '+messages-mget', '--message-ids', messageId,
      '--download-resources', '--no-reactions', '--as', 'bot', '--json', ...PROFILE_ARGS],
    { cwd: INBOX_DIR, timeoutMs: 60_000 },
  )
  const msg = result?.data?.messages?.find((item: any) => item.message_id === messageId)
  if (!msg) throw new Error(`message ${messageId} was not returned by lark-cli`)
  const resources = Array.isArray(msg.resources) ? msg.resources : []
  for (const resource of resources) {
    if (resource?.error) throw new Error(`resource download failed for ${messageId}: ${resource.error}`)
    if (!resource?.local_path) throw new Error(`resource download returned no local_path for ${messageId}`)
  }
  return {
    resources,
    messageType: typeof msg.msg_type === 'string' ? msg.msg_type : undefined,
    replyTo: typeof msg.reply_to === 'string' && msg.reply_to ? msg.reply_to : undefined,
    text: typeof msg.content === 'string' ? msg.content : undefined,
  }
}

// A message recalled (撤回) while it sat in the quiet-window buffer should die
// silently — the sender changed their mind before we ever showed it to Claude.
// There is no recall event in lark-cli's catalog, so we re-check the message's
// deleted flag at flush time instead.
async function isRecalled(messageId: string): Promise<boolean> {
  const result = await runLarkJson(
    ['im', '+messages-mget', '--message-ids', messageId,
      '--no-reactions', '--as', 'bot', '--json', ...PROFILE_ARGS],
    { timeoutMs: 30_000 },
  )
  const message = result?.data?.messages?.find((item: any) => item.message_id === messageId)
  if (!message) throw new Error(`Cannot verify message ${messageId}`)
  return message.deleted === true
}

const runtime = createInboundRuntime({
  store,
  allowedChatIds: ALLOWED_CHAT_IDS,
  sourceRoutes: CHAT_ROUTES,
  senderAllowed: senderId => SENDERS.has(senderId),
  fetchMessage,
  isRecalled,
  notify: params => mcp.notification({ method: 'notifications/claude/channel', params }),
  onRepeatedFailure: async (message, error, attempts) => {
    process.stderr.write(`feishu channel: ${message.messageId} still pending after ${attempts} attempts: ${error}\n`)
  },
  log: line => process.stderr.write(line),
  debounceMs: DEBOUNCE_MS,
  maxHoldMs: MAX_HOLD_MS,
})

// ── startup backfill ──────────────────────────────────────────────────────────
// Re-read each owned chat's complete history range by following the official
// page_token contract. A single page would silently skip message 51 onward.
async function backfillChat(chatId: string, chatType: string): Promise<void> {
  const startMs = store.getBackfillStartMs(chatId, 0) ?? Date.now()
  const startIso = new Date(startMs).toISOString()
  const messages = await collectAllChatMessages(async pageToken => {
    const args = ['im', '+chat-messages-list', '--chat-id', chatId, '--start', startIso,
      '--order', 'asc', '--page-size', '50', '--no-reactions', '--as', 'bot', '--json',
      ...PROFILE_ARGS]
    if (pageToken) args.push('--page-token', pageToken)
    const result = await runLarkJson(args, { timeoutMs: 120_000 })
    return result?.data ?? {}
  })
  // The row's own timestamp — NOT Date.now(). Using "now" would fling the cursor
  // to the present, so anything this run failed to actually process could never
  // be backfilled again (a short-lived session would silently eat the queue).
  const rowMs = (raw: unknown): number => {
    const s = String(raw ?? '')
    const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/)
    if (m) return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], Number(m[6] ?? 0)).getTime()
    const n = Number(s)
    if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n
    return Date.now()
  }

  let missed = 0
  for (const row of messages) {
    if (row?.deleted) continue
    if (row?.sender?.sender_type !== 'user') continue // skip the bot's own messages
    const id = String(row.message_id ?? '')
    const created = rowMs(row.create_time)
    if (!id || store.isDelivered(id)) continue
    // The CLI renders history times to the minute. The server already filtered by --start.
    if (created < Math.floor(startMs / 60_000) * 60_000) continue
    missed++
    await runtime.acceptLine(JSON.stringify({
      type: EVENT_KEY,
      event_id: `backfill-${id}`,
      message_id: id,
      chat_id: chatId,
      chat_type: chatType || 'p2p',
      message_type: String(row.msg_type ?? 'text'),
      sender_id: String(row.sender?.id ?? ''),
      content: String(row.content ?? ''),
      create_time: String(Math.max(startMs, created)),
    }))
  }
  if (missed > 0) process.stderr.write(`feishu channel: backfilled ${missed} missed message(s) from ${chatId}\n`)
}

// Delivery marks a message done, but only a LIVE session actually processes it.
// A session that dies moments after startup (an accidental/test launch) would
// otherwise swallow the whole missed-message queue: delivered → cursor advanced →
// never seen by anyone. Waiting proves the session is real before we drain.
const BACKFILL_DELAY_MS = 20_000

let backfillRunning = false
async function backfill(): Promise<void> {
  if (backfillRunning) return
  backfillRunning = true
  try {
    await new Promise(r => setTimeout(r, BACKFILL_DELAY_MS))
    if (shuttingDown) return
    for (const chat of store.listChats()) {
      if (!canUseChat(CHAT_ROUTES, chat.chatId)) continue
      if (shuttingDown) return
      try { await backfillChat(chat.chatId, chat.chatType) } catch (err) {
        process.stderr.write(`feishu channel: backfill failed for ${chat.chatId}: ${err}\n`)
      }
    }
    await runtime.retryDue(500)
  } finally {
    backfillRunning = false
  }
}

let consumer: ReturnType<typeof Bun.spawn> | null = null
let shuttingDown = false
let requestedExitCode = 0

async function runConsumer(): Promise<void> {
  for (let attempt = 1; !shuttingDown; attempt++) {
    try {
      // stdin must stay OPEN: an unbounded `event consume` (no --timeout/
      // --max-events) treats stdin EOF as a stop signal. 'ignore' gives the
      // child a closed stdin → instant EOF → it exits with "context canceled".
      // 'pipe' hands us a writable we simply never close.
      const activeConsumer = Bun.spawn([LARK, 'event', 'consume', EVENT_KEY, '--as', 'bot', ...PROFILE_ARGS], {
        stdout: 'pipe',
        stderr: 'pipe',
        stdin: 'pipe',
        env: CHILD_ENV,
      })
      consumer = activeConsumer
      process.stderr.write(`feishu channel: consuming ${EVENT_KEY} via ${LARK}\n`)
      // Drain stderr in the background for diagnostics.
      void (async () => {
        try {
          const dec = new TextDecoder()
          for await (const chunk of activeConsumer.stderr as ReadableStream<Uint8Array>) {
            const s = dec.decode(chunk).trim()
            if (s) process.stderr.write(`[lark-cli consume] ${s}\n`)
          }
        } catch {}
      })()
      // Read stdout NDJSON line by line.
      const dec = new TextDecoder()
      let buf = ''
      for await (const chunk of activeConsumer.stdout as ReadableStream<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true })
        let nl: number
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, '')
          buf = buf.slice(nl + 1)
          // Awaited so a media message's resource download completes (and stays
          // ordered) before the next line is processed.
          if (line.trim()) await runtime.acceptLine(line)
        }
      }
      await activeConsumer.exited
      if (shuttingDown) return
      attempt = activeConsumer.exitCode === 0 ? 1 : attempt
    } catch (err) {
      if (shuttingDown) return
      process.stderr.write(`feishu channel: consumer error: ${err}\n`)
    }
    const delay = Math.min(2000 * attempt, 15000)
    process.stderr.write(`feishu channel: consumer ended, restarting in ${delay / 1000}s\n`)
    await new Promise(r => setTimeout(r, delay))
  }
}

const knownChats = new Set(store.listChats().map(chat => chat.chatId))
for (const [chatId, type] of Object.entries(CHAT_ROUTES)) {
  // A new installation must not execute messages sent before it was enabled.
  if (!knownChats.has(chatId)) store.ensureChat(chatId, type, Math.ceil(Date.now() / 1000) * 1000)
}
void runConsumer()
void backfill()
let recoveryEnabled = false
const recoveryEnableTimer = setTimeout(() => {
  recoveryEnabled = true
  if (!shuttingDown) void runtime.retryDue(100)
}, BACKFILL_DELAY_MS)
const retryTimer = setInterval(() => {
  if (!shuttingDown && recoveryEnabled) void runtime.retryDue(100)
}, 10_000)
retryTimer.unref()
const backfillTimer = setInterval(() => {
  if (!shuttingDown) void backfill()
}, 5 * 60_000)
backfillTimer.unref()

let healthCheckRunning = false
let healthFailures = 0
const healthTimer = setInterval(() => {
  if (shuttingDown || healthCheckRunning || !consumer) return
  healthCheckRunning = true
  void runLarkJson(
    ['event', 'status', '--json', ...PROFILE_ARGS],
    { timeoutMs: 20_000, requireOk: false },
  )
    .then(status => {
      const expectedAppId = process.env.FEISHU_EXPECTED_APP_ID
      if (expectedAppId) assertExpectedConsumer(status, expectedAppId)
      healthFailures = 0
    })
    .catch(error => {
      healthFailures++
      process.stderr.write(`feishu channel: subscription health check failed (${healthFailures}/2): ${error}\n`)
      if (healthFailures >= 2) {
        healthFailures = 0
        const unhealthy = consumer
        try { (unhealthy?.stdin as any)?.end?.() } catch {}
        setTimeout(() => { try { if (consumer === unhealthy) unhealthy?.kill() } catch {} }, 3000)
      }
    })
    .finally(() => { healthCheckRunning = false })
}, 60_000)
healthTimer.unref()

// ── shutdown ──────────────────────────────────────────────────────────────────
// When Claude Code closes the MCP connection, stdin EOFs. Tear down the consumer
// (SIGTERM, not kill -9 — a hard kill can leak the server-side subscription; the
// lark-cli bus daemon also auto-exits ~30s after its last consumer).

function shutdown(exitCode = 0): void {
  requestedExitCode = Math.max(requestedExitCode, exitCode)
  if (shuttingDown) return
  shuttingDown = true
  process.stderr.write('feishu channel: shutting down\n')
  // Buffered messages are already durable pending. Do not emit them into a
  // transport that is closing; the next runtime drains them safely.
  runtime.close()
  clearTimeout(recoveryEnableTimer)
  clearInterval(retryTimer)
  clearInterval(backfillTimer)
  clearInterval(healthTimer)
  clearInterval(leaseTimer)
  releaseRuntimeLease()
  // Graceful: closing the consumer's stdin is lark-cli's documented stop signal
  // — it tears down the websocket subscription cleanly. kill() is the fallback.
  try { (consumer?.stdin as any)?.end?.() } catch {}
  setTimeout(() => {
    try { consumer?.kill() } catch {}
    try { store.close() } catch {}
    process.exit(requestedExitCode)
  }, 1500)
}
process.stdin.on('end', shutdown)
process.stdin.on('close', shutdown)
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
process.on('SIGHUP', shutdown)

// Orphan watchdog — stdin events don't always fire if the parent chain is
// severed by a crash. Poll for a dead stdin pipe and self-terminate.
setInterval(() => {
  if (shuttingDown) return
  if (process.stdin.destroyed || (process.stdin as any).readableEnded) shutdown()
}, 5000).unref()

process.on('unhandledRejection', err => {
  process.stderr.write(`feishu channel: unhandled rejection: ${err}\n`)
  shutdown(1)
})
process.on('uncaughtException', err => {
  process.stderr.write(`feishu channel: uncaught exception: ${err}\n`)
  shutdown(1)
})
