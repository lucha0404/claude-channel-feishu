import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

describe('ordinary Claude passive mode', () => {
  test('does not create a ledger or touch Feishu when the dedicated launcher flag is absent', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'feishu-passive-test-'))
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['run', '--cwd', import.meta.dir, '--shell=bun', '--silent', 'start'],
      cwd: import.meta.dir,
      env: { FEISHU_ENABLE_INBOUND: '0', FEISHU_STATE_DIR: stateDir },
      stderr: 'pipe',
    })
    const client = new Client({ name: 'passive-test', version: '1.0.0' })
    await client.connect(transport)

    const tools = await client.listTools()
    expect(tools.tools.map(tool => tool.name)).toContain('reply')
    const reply = await client.callTool({
      name: 'reply', arguments: { chat_id: 'oc_should_not_send', text: 'must stay local' },
    })
    expect(reply.isError).toBe(true)
    expect(existsSync(join(stateDir, 'delivery.sqlite'))).toBe(false)

    await client.close()
  }, 15_000)
})
