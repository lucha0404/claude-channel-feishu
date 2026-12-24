import { describe, expect, test } from 'bun:test'
import { collectAllChatMessages } from './backfill-pagination.ts'

describe('backfill pagination', () => {
  test('follows the official page_token contract until has_more is false', async () => {
    const seen: Array<string | undefined> = []
    const messages = await collectAllChatMessages(async pageToken => {
      seen.push(pageToken)
      if (!pageToken) return { messages: [{ message_id: 'om_1' }], has_more: true, page_token: 'p2' }
      return { messages: [{ message_id: 'om_2' }], has_more: false, page_token: '' }
    })

    expect(seen).toEqual([undefined, 'p2'])
    expect(messages.map(row => row.message_id)).toEqual(['om_1', 'om_2'])
  })

  test('rejects a repeated token instead of looping forever', async () => {
    await expect(collectAllChatMessages(async () => ({
      messages: [], has_more: true, page_token: 'same',
    }))).rejects.toThrow('repeated page token')
  })
})
