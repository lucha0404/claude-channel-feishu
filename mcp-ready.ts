import type { Server } from '@modelcontextprotocol/sdk/server/index.js'

export function createMcpInitializationBarrier(server: Server, timeoutMs = 60_000): {
  wait(): Promise<void>
} {
  let initialized = false
  let resolveInitialized!: () => void
  const initializedPromise = new Promise<void>(resolve => { resolveInitialized = resolve })

  server.oninitialized = () => {
    if (initialized) return
    initialized = true
    resolveInitialized()
  }

  return {
    wait: async () => {
      if (initialized) return
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          initializedPromise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`MCP client did not initialize within ${timeoutMs}ms`)),
              timeoutMs,
            )
          }),
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
    },
  }
}
