export function parseChatRoutes(raw: string): Record<string, string> {
  const routes: Record<string, string> = {}
  for (const entry of raw.split(';')) {
    const match = /^(p2p|group)=(oc_[a-zA-Z0-9_]+)$/.exec(entry.trim())
    if (!match || Object.hasOwn(routes, match[2])) {
      throw new Error('FEISHU_CHAT_ROUTES requires distinct p2p=oc_... or group=oc_... entries separated by semicolons')
    }
    routes[match[2]] = match[1]
  }
  return routes
}

export function parseSenders(raw: string): Set<string> {
  const senders = raw.split(',').map(id => id.trim())
  if (!senders.every(id => /^ou_[a-zA-Z0-9_]+$/.test(id))) {
    throw new Error('FEISHU_ALLOWED_SENDERS requires one or more comma-separated ou_... IDs')
  }
  return new Set(senders)
}

export function isInboundDutyEnabled(raw: string | undefined): boolean {
  return raw === '1'
}

export function canUseChat(routes: Record<string, string>, chatId: string): boolean {
  return Object.hasOwn(routes, chatId)
}

export function assertExpectedConsumer(status: any, expectedAppId: string): void {
  if (!expectedAppId) return
  const app = Array.isArray(status?.apps)
    ? status.apps.find((item: any) => item?.app_id === expectedAppId)
    : undefined
  const activeConsumers = Number(app?.active_consumers ?? 0)
  if (!app?.running || activeConsumers === 0) {
    throw new Error(`expected app ${expectedAppId} has no active consumer`)
  }
  if (activeConsumers !== 1) {
    throw new Error(`expected exactly one active consumer for app ${expectedAppId}; got ${activeConsumers}`)
  }
}
