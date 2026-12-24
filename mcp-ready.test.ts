import { describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { createMcpInitializationBarrier } from './mcp-ready.ts'

describe('MCP initialization barrier', () => {
  test('does not open inbound delivery before the client sends initialized', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const server = new Server({ name: 'ready-test', version: '1.0.0' }, { capabilities: {} })
    const barrier = createMcpInitializationBarrier(server, 2_000)
    await server.connect(serverTransport)

    let ready = false
    const waiting = barrier.wait().then(() => { ready = true })
    await Bun.sleep(10)
    expect(ready).toBe(false)

    const client = new Client({ name: 'ready-client', version: '1.0.0' })
    await client.connect(clientTransport)
    await waiting
    expect(ready).toBe(true)

    await client.close()
    await server.close()
  })
})
