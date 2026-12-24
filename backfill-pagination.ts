export async function collectAllChatMessages(
  fetchPage: (pageToken?: string) => Promise<{
    messages?: any[]
    has_more?: boolean
    page_token?: string
  }>,
  maxPages = 10_000,
): Promise<any[]> {
  const messages: any[] = []
  const seenTokens = new Set<string>()
  let pageToken: string | undefined

  for (let page = 1; page <= maxPages; page++) {
    const result = await fetchPage(pageToken)
    if (Array.isArray(result.messages)) messages.push(...result.messages)
    if (!result.has_more) return messages

    const next = String(result.page_token ?? '')
    if (!next) throw new Error('lark-cli reported has_more without a page_token')
    if (seenTokens.has(next)) throw new Error(`lark-cli returned repeated page token: ${next}`)
    seenTokens.add(next)
    pageToken = next
  }

  throw new Error(`lark-cli pagination exceeded ${maxPages} pages`)
}
