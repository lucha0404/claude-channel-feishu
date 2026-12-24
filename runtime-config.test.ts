import { describe, expect, test } from 'bun:test'
import { assertExpectedConsumer, canUseChat, isInboundDutyEnabled, parseChatRoutes, parseSenders } from './runtime-config.ts'

describe('duty runtime boundaries', () => {
  test('parses two explicit routes and rejects a third chat', () => {
    const routes = parseChatRoutes('group=oc_group;p2p=oc_dm')
    expect(routes).toEqual({ oc_group: 'group', oc_dm: 'p2p' })
    expect(canUseChat(routes, 'oc_group')).toBe(true)
    expect(canUseChat(routes, 'oc_other')).toBe(false)
  })

  test('refuses missing or malformed access lists', () => {
    expect(() => parseChatRoutes('')).toThrow()
    expect(() => parseChatRoutes('group=oc_group;p2p=oc_group')).toThrow()
    expect(() => parseChatRoutes('p2p=oc_dm;invalid')).toThrow()
    expect(() => parseSenders('')).toThrow()
    expect(() => parseSenders('ou_user,*')).toThrow()
    expect(parseSenders('ou_user, ou_admin')).toEqual(new Set(['ou_user', 'ou_admin']))
    expect(canUseChat({}, 'oc_any')).toBe(false)
  })

  test('ordinary Claude sessions cannot start the Feishu consumer implicitly', () => {
    expect(isInboundDutyEnabled(undefined)).toBe(false)
    expect(isInboundDutyEnabled('')).toBe(false)
    expect(isInboundDutyEnabled('true')).toBe(false)
    expect(isInboundDutyEnabled('1')).toBe(true)
  })

  test('another healthy app cannot mask a missing channel consumer', () => {
    expect(() => assertExpectedConsumer({
      apps: [{ app_id: 'cli_other', running: true, active_consumers: 3 }],
    }, 'cli_channel')).toThrow('cli_channel')
  })

  test('accepts only the expected app with an active consumer', () => {
    expect(assertExpectedConsumer({
      apps: [
        { app_id: 'cli_other', running: true, active_consumers: 3 },
        { app_id: 'cli_channel', running: true, active_consumers: 1 },
      ],
    }, 'cli_channel')).toBeUndefined()
    expect(() => assertExpectedConsumer({
      apps: [{ app_id: 'cli_channel', running: true, active_consumers: 0 }],
    }, 'cli_channel')).toThrow('no active consumer')
    expect(() => assertExpectedConsumer({
      apps: [{ app_id: 'cli_channel', running: true, active_consumers: 2 }],
    }, 'cli_channel')).toThrow('expected exactly one')
  })
})
