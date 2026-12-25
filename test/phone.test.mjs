// Offline checks for dsh-phone: tool registration, input validation, and the
// missing-adb error path. Uses a throwaway DSH_HOME and never touches a device.
// Usage: node --test test/phone.test.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const tmpHome = mkdtempSync(join(tmpdir(), 'dsh-phone-test-'))
process.env.DSH_HOME = tmpHome

const mod = await import(new URL('../index.js', import.meta.url).href)

function load(config) {
  const tools = new Map()
  const ctx = {
    tools: { register(tool) { tools.set(tool.name, tool) } },
    workingDirectory: { get: () => tmpHome },
    logger: { warn() {} },
  }
  mod.apply(ctx, config)
  return tools
}

const tools = load({ devices: [], adbPath: join(tmpHome, 'no-such-adb.exe') })

test('registers the five phone_* tools', () => {
  assert.deepEqual([...tools.keys()].sort(), [
    'phone_input',
    'phone_screenshot',
    'phone_shell',
    'phone_status',
    'phone_tap',
  ])
  for (const tool of tools.values()) {
    assert.equal(tool.parameters.type, 'object')
    assert.equal(tool.output.schema.type, 'object')
    assert.equal(typeof tool.execute, 'function')
  }
})

test('phone_tap requires x and y', () => {
  const schema = tools.get('phone_tap').parameters
  assert.deepEqual(schema.required, ['x', 'y'])
})

test('phone_shell requires command', () => {
  assert.deepEqual(tools.get('phone_shell').parameters.required, ['command'])
})

test('phone_input rejects non-ASCII text before touching adb', async () => {
  await assert.rejects(
    () => tools.get('phone_input').execute({ text: '你好' }, {}),
    /ASCII/,
  )
})

test('phone_input rejects unknown keys before touching adb', async () => {
  await assert.rejects(
    () => tools.get('phone_input').execute({ key: 'nope' }, {}),
    /未知按键/,
  )
})

test('phone_input needs text or key', async () => {
  await assert.rejects(
    () => tools.get('phone_input').execute({}, {}),
    /需要 text 或 key/,
  )
})

test('device tool reports a missing adb instead of hanging', async () => {
  await assert.rejects(
    () => tools.get('phone_tap').execute({ x: 1, y: 2 }, {}),
    /adb/,
  )
})

test('loading writes a trace line under DSH_HOME/logs', () => {
  const log = readFileSync(join(tmpHome, 'logs', 'phone-plugin.log'), 'utf8')
  assert.match(log, /loaded adb=/)
})

test.after(() => {
  rmSync(tmpHome, { recursive: true, force: true })
})
