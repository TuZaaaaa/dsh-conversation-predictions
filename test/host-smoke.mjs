/**
 * Offline smoke test for the Host half: wires a fake Cordis context around
 * `apply()` and drives the route handler once, so transcript folding, model
 * call, cleaning and caching run without a live Harness.
 *
 * Run: node test/host-smoke.mjs
 */
import assert from 'node:assert/strict'
import { apply } from '../index.js'

const MESSAGES = [
  { role: 'system', content: [{ type: 'text', text: 'ignored system prompt' }] },
  { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我把 TS 严格模式打开' }] },
  { role: 'assistant', content: [{ type: 'text', text: '好的，已经修改 tsconfig.json。' }] },
  { role: 'user', source: { kind: 'tool' }, content: [{ type: 'text', text: 'tool noise' }] },
]

const session = {
  seq: 7,
  deriveMessages: () => MESSAGES,
  requestContext: () => ({ provider: 'session-provider', model: 'session-model' }),
}

const seenCalls = []
const prompts = []

const makeCtx = (routes, deps) => {
  const ctx = {
    inject(names, callback) {
      for (const name of names) if (!(name in deps)) throw new Error(`missing dep ${name}`)
      callback(ctx)
    },
    effect(fn) {
      const dispose = fn()
      assert.equal(typeof dispose, 'function', 'effect must return a disposer')
      return dispose
    },
    get(name) {
      return deps[name]
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    get connection() { return deps.connection },
  }
  return ctx
}

const routes = []
/**
 * Fake `llm` service: `prepareCall` applies the caller's configure callback
 * against a model advertising one reasoning effort, then the behavior streams.
 */
function fakeLlm(behavior) {
  return {
    async prepareCall(config, signal, configure) {
      assert.equal(typeof signal?.aborted, 'boolean', 'prepareCall receives a signal')
      const model = { reasoning: { efforts: [{ id: 'low' }] } }
      const controls = configure === undefined ? config : configure({ ...config }, model)
      return { config: controls, stream: behavior }
    },
  }
}

const deps = {
  webServer: undefined,
  connection: undefined,
  sessions: { get: (id) => (id === 'session-1' ? session : undefined) },
  agentDefaultModel: { currentSelection: () => ({ provider: 'profile-provider', model: 'profile-model' }) },
  llm: fakeLlm(async function* (options) {
    seenCalls.push(options)
    prompts.push(options.system)
    const first = options.messages[0].content[0].text
    assert.match(first, /Human: 帮我把 TS 严格模式打开/)
    assert.match(first, /Assistant: 好的/)
    assert.doesNotMatch(first, /tool noise/)
    assert.doesNotMatch(first, /ignored system prompt/)
    yield { type: 'text-delta', index: 0, text: '"顺便把 strictNullChecks' }
    yield { type: 'text-delta', index: 0, text: ' 也打开。"' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }),
}
deps.webServer = makeCtx(routes, deps).webServer
deps.connection = { requestRejection: () => undefined }

const ctx = makeCtx(routes, deps)
apply(ctx)
assert.equal(routes.length, 1, 'one route registered')
assert.equal(routes[0].path, '/conversation-predictions/predict')
assert.equal(routes[0].kind, 'exact')
assert.equal(routes[0].auth, 'required')

const request = (body) => ({
  method: 'POST',
  headers: {},
  async *[Symbol.asyncIterator]() {
    yield Buffer.from(JSON.stringify(body))
  },
})

const respond = async (route, req, peer) => {
  const out = { statusCode: 0, headers: {}, body: '' }
  const res = {
    set statusCode(value) { out.statusCode = value },
    get statusCode() { return out.statusCode },
    setHeader(name, value) { out.headers[name] = value },
    end(chunk) { out.body = chunk ?? '' },
  }
  await route.handler(req, res, peer)
  return { ...out, json: out.body === '' ? undefined : JSON.parse(out.body) }
}

const first = await respond(routes[0], request({ sessionId: 'session-1' }))
assert.equal(first.statusCode, 200)
// Wrapping quotes are stripped; both deltas are concatenated into one line.
assert.equal(first.json.text, '顺便把 strictNullChecks 也打开。')
assert.equal(first.json.model, 'profile-model')
assert.equal(seenCalls.length, 1)
assert.equal(seenCalls[0].purpose, 'conversation-predictions')
// The least advertised reasoning effort buys the output budget for the answer.
assert.equal(seenCalls[0].reasoningEffort, 'low')
assert.equal(seenCalls[0].maxTokens, 1200)
// `stop` is not portable (the pi-ai adapter rejects it), so the request omits it.
assert.equal(seenCalls[0].stop, undefined)

// Second identical request is served from the cache: no second model call.
const second = await respond(routes[0], request({ sessionId: 'session-1' }))
assert.equal(second.json.text, first.json.text)
assert.equal(second.json.cached, true)
assert.equal(seenCalls.length, 1, 'cache must not re-call the model')

// Legacy connection denies before session lookup or cached prediction access.
const sessionStore = deps.sessions
let reads = 0
deps.sessions = { get(id) { reads++; return sessionStore.get(id) } }
for (const status of [401, 403]) {
  deps.connection = { requestRejection: () => status }
  const denied = await respond(routes[0], request({ sessionId: 'session-1' }))
  assert.equal(denied.statusCode, status)
  assert.equal(denied.body, '')
}
assert.equal(reads, 0)
assert.equal(seenCalls.length, 1)

// New carrier supplies an admitted Peer; no legacy method is needed.
// Missing or non-owner identity must not reach even a cached prediction.
deps.connection = {}
for (const peer of [undefined, null, { principal: { kind: 'remote' } }]) {
  const denied = await respond(routes[0], request({ sessionId: 'session-1' }), peer)
  assert.equal(denied.statusCode, 403)
  assert.equal(denied.body, '')
}
assert.equal(reads, 0)
assert.equal(seenCalls.length, 1)
const owner = await respond(routes[0], request({ sessionId: 'session-1' }), {
  principal: { kind: 'owner' },
})
assert.equal(owner.statusCode, 200)
assert.equal(owner.json.text, first.json.text)
assert.equal(owner.json.cached, true)
assert.equal(reads, 1)
assert.equal(seenCalls.length, 1)
deps.sessions = sessionStore
deps.connection = { requestRejection: () => undefined }


// Unknown session answers without a model call.
const unknown = await respond(routes[0], request({ sessionId: 'missing' }))
assert.equal(unknown.statusCode, 200)
assert.equal(unknown.json.text, '')
assert.equal(unknown.json.reason, 'unknown-session')
assert.equal(seenCalls.length, 1)

// Malformed body and wrong method are refused.
const bad = await respond(routes[0], request({ nope: 1 }))
assert.equal(bad.statusCode, 400)
const wrongMethod = await respond(routes[0], { method: 'GET', headers: {} })
assert.equal(wrongMethod.statusCode, 405)

// A provider failure degrades to an empty prediction, not a rejected request.
seenCalls.length = 0
const failing = {
  get: () => ({
    seq: 9,
    deriveMessages: () => MESSAGES,
    requestContext: () => undefined,
  }),
}
deps.sessions = failing
deps.agentDefaultModel = { currentSelection: () => ({ provider: 'p', model: 'm' }) }
deps.llm = fakeLlm(async function* () {
  yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'slow down' } } }
})
const routes2 = []
apply(makeCtx(routes2, deps))
const failed = await respond(routes2[0], request({ sessionId: 'session-1' }))
assert.equal(failed.statusCode, 200)
assert.equal(failed.json.text, '')
assert.equal(failed.json.error, 'RATE_LIMIT')

// A route that cannot even be prepared also degrades, with its own code.
deps.sessions = { get: () => ({ seq: 11, deriveMessages: () => MESSAGES, requestContext: () => undefined }) }
deps.llm = {
  async prepareCall() {
    const error = new Error('no adapter')
    error.code = 'NO_ADAPTER'
    throw error
  },
}
const routes3 = []
apply(makeCtx(routes3, deps))
const unprepared = await respond(routes3[0], request({ sessionId: 'session-1' }))
assert.equal(unprepared.json.text, '')
assert.equal(unprepared.json.error, 'NO_ADAPTER')

// A model that answers NONE produces no chip, and the raw echo stays short.
deps.llm = fakeLlm(async function* () {
  yield { type: 'text-delta', index: 0, text: 'NONE' }
  yield { type: 'finish', reason: { kind: 'stop' } }
})
const routes4 = []
apply(makeCtx(routes4, deps))
const none = await respond(routes4[0], request({ sessionId: 'session-1' }))
assert.equal(none.json.text, '')
assert.equal(none.json.raw, 'NONE')

console.log('host-smoke: ok')
