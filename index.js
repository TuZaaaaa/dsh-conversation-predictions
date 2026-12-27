/**
 * Host half of conversation-predictions.
 *
 * One route, `POST /conversation-predictions/predict`, answers with a short
 * guess of what the human would type next in one Session. The Web half only
 * renders that guess and lets Tab accept it; the transcript is read and the
 * model is called here, on the Host, so the browser never holds provider
 * credentials or session history it did not already have.
 *
 * New WebServer versions authenticate routes before dispatch and pass an
 * admitted Peer. Older versions require the connection's requestRejection
 * gate. Only the owner may read a transcript or trigger a prediction.
 */

/** Route the browser half posts to; both halves must agree. */
const ROUTE_PATH = '/conversation-predictions/predict'
/** Prediction bodies are tiny JSON objects; anything larger is hostile. */
const MAX_BODY_BYTES = 64 * 1024
/** One prediction stays a one-line nudge, not a paragraph. */
const MAX_CHARS = 160
/** Recent turns handed to the model; older context rarely changes the guess. */
const MAX_TURNS = 10
/** Per-message text ceiling so a long tool dump cannot flood the prompt. */
const MAX_MESSAGE_CHARS = 700
/** A cached prediction for an unchanged log is reused for this long. */
const CACHE_TTL_MS = 120_000
/** Host-side cap on one prediction request. */
const TIMEOUT_MS = 20_000
/** Output budget: one short line, with room for a little preamble. */
const MAX_OUTPUT_TOKENS = 1200
/** Provider-neutral classification for the auxiliary request. */
const PURPOSE = 'conversation-predictions'

const SYSTEM_PROMPT = [
  'You predict the next message a human will type to a coding agent.',
  'Read the conversation and answer with exactly that message and nothing else:',
  'one line, at most 20 words, in the language the human has been using.',
  'Write it as the human would type it, without quotes, list markers, or a "User:" prefix.',
  'Prefer a concrete next step that continues the work, such as a follow-up instruction,',
  'a confirmation, or a question about the current task.',
  'Only when the conversation gives no basis at all, answer with the single word NONE.',
].join(' ')

// The new carrier supplies an admitted Peer; legacy hosts supply no Peer.
function rejected(ctx, req, res, peer) {
  let rejection
  if (peer !== undefined) {
    if (peer?.principal?.kind === 'owner') return false
    rejection = 403
  } else {
    const connection = ctx.connection
    if (typeof connection?.requestRejection === 'function') {
      rejection = connection.requestRejection(req)
      if (rejection === undefined) return false
    } else {
      // No admitted identity and no legacy gate: fail closed.
      rejection = 403
    }
  }
  res.statusCode = rejection
  res.end()
  return true
}

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/** Collect a bounded request body as UTF-8 text; null past the ceiling. */
async function readBoundedBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > MAX_BODY_BYTES) {
      req.resume()
      return null
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

/** Validate one predict body at the wire: a JSON object with a string sessionId. */
function parsePredictBody(text) {
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof body !== 'object' || body === null) return null
  const { sessionId } = body
  return typeof sessionId === 'string' && sessionId.length > 0 ? { sessionId } : null
}

/** Flatten one message's text blocks into a single line. */
function messageText(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/** Render the tail of a session log as an alternating speaker transcript. */
function transcriptOf(session) {
  let messages
  try {
    messages = session.deriveMessages()
  } catch {
    return ''
  }
  const lines = []
  for (const message of messages) {
    const role = message?.role
    if (role !== 'user' && role !== 'assistant') continue
    // Tool results and other synthesized turns are not what the human typed.
    if (role === 'user' && message?.source?.kind !== 'user') continue
    let text = messageText(message).trim()
    if (text === '') continue
    if (text.length > MAX_MESSAGE_CHARS) text = `${text.slice(0, MAX_MESSAGE_CHARS)}…`
    lines.push(`${role === 'user' ? 'Human' : 'Assistant'}: ${text}`)
  }
  return lines.slice(-MAX_TURNS).join('\n\n')
}

/** Resolve the model route: the profile default, else the session's own route. */
function routeOf(ctx, session) {
  const selection = ctx.get('agentDefaultModel')?.currentSelection()
  if (typeof selection?.provider === 'string' && typeof selection?.model === 'string') {
    return { provider: selection.provider, model: selection.model }
  }
  const context = session?.requestContext?.()
  if (typeof context?.provider === 'string' && typeof context?.model === 'string') {
    return { provider: context.provider, model: context.model }
  }
  return undefined
}

/** Strip the shapes a model uses when it forgets to answer with a bare message. */
function cleanPrediction(raw) {
  let text = String(raw ?? '').trim()
  if (text === '') return ''
  // Keep the first non-empty line: one prediction is one line.
  const line = text.split('\n').map((part) => part.trim()).find((part) => part !== '') ?? ''
  text = line
  // Drop speaker prefixes the model may have imitated from the transcript.
  text = text.replace(/^(?:Human|User|Assistant)\s*:\s*/i, '')
  // Drop matched wrapping quotes or backticks.
  const pairs = [['"', '"'], ["'", "'"], ['“', '”'], ['「', '」'], ['`', '`']]
  for (const [open, close] of pairs) {
    if (text.length >= 2 && text.startsWith(open) && text.endsWith(close)) {
      text = text.slice(open.length, text.length - close.length).trim()
      break
    }
  }
  // The declared no-prediction answer.
  if (/^none[.!]?$/i.test(text)) return ''
  if (text.length > MAX_CHARS) {
    const cut = text.slice(0, MAX_CHARS)
    const lastSpace = cut.lastIndexOf(' ')
    text = (lastSpace > 40 ? cut.slice(0, lastSpace) : cut).trim()
  }
  return text
}

/** Stream one completion and return its text; throws on provider failure. */
async function complete(ctx, route, transcript, signal) {
  const llm = ctx.get('llm')
  if (llm === undefined) {
    const error = new Error('conversation-predictions: no llm service')
    error.code = 'NO_LLM_SERVICE'
    throw error
  }
  // Predictions are a short heuristic, not a task: take the least reasoning
  // effort the route offers, so the output budget buys the answer rather than
  // a long think. This mirrors the shipped session-title producer.
  const call = await llm.prepareCall(
    { provider: route.provider, model: route.model, maxTokens: MAX_OUTPUT_TOKENS, temperature: 0.6 },
    signal,
    (controls, model) => {
      const ids = (model?.reasoning?.efforts ?? []).map((effort) => effort.id)
      const least = ['off', 'none', 'minimal', 'low'].find((id) => ids.includes(id)) ?? ids[0]
      return least === undefined ? controls : { ...controls, reasoningEffort: least }
    },
  )
  const options = {
    ...call.config,
    system: SYSTEM_PROMPT,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `Conversation so far:\n\n${transcript}\n\nWhat would the human most likely type next?`,
          },
        ],
      },
    ],
    purpose: PURPOSE,
    signal,
  }
  let text = ''
  for await (const chunk of call.stream(options)) {
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    // Some routes settle the whole block instead of streaming deltas.
    if (chunk.type === 'block-end' && text === ''
      && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') text = chunk.block.text
    if (chunk.type === 'finish') {
      const reason = chunk.reason
      if (reason?.kind === 'error' || reason?.kind === 'aborted') {
        const error = new Error(reason.failure?.message ?? 'conversation-predictions: model call failed')
        error.code = reason.failure?.code ?? 'LLM_FAILURE'
        throw error
      }
    }
  }
  return text
}

/**
 * Predict one Session's next human message.
 * @param ctx - plugin context with `sessions` and `llm`.
 * @param sessionId - target Session id from the browser.
 * @param signal - cancellation for the model call.
 * @returns the cleaned prediction, empty when there is nothing to say.
 */
async function predict(ctx, sessionId, signal) {
  const session = ctx.get('sessions')?.get(sessionId)
  if (session === undefined) return { text: '', reason: 'unknown-session' }
  const transcript = transcriptOf(session)
  if (transcript === '') return { text: '', reason: 'empty-session' }
  const route = routeOf(ctx, session)
  if (route === undefined) return { text: '', reason: 'no-route' }
  const raw = await complete(ctx, route, transcript, signal)
  // `raw` is the model's own echo, kept short: it makes an empty prediction
  // diagnosable without a second request.
  const text = cleanPrediction(raw)
  return {
    text,
    model: route.model,
    // Only an empty prediction needs the echo, to show what the model said.
    ...text === '' && raw !== '' ? { raw: raw.trim().slice(0, 200) } : {},
  }
}

/**
 * Register the prediction route behind the connection trust fence.
 * @param ctx - Host context; the route needs the composition's `webServer`
 * and `connection` trust service, so the plugin stays inactive without them.
 */
export function apply(ctx) {
  // Optional services: a profile without the Web host simply has no route.
  ctx.inject(['webServer', 'connection'], (child) => {
    /** sessionId -> last prediction for the log length it was computed at. */
    const cache = new Map()
    /** sessionId -> in-flight prediction, so parallel tabs share one model call. */
    const inflight = new Map()

    const cachedOrRun = (sessionId, seq) => {
      const hit = cache.get(sessionId)
      if (hit !== undefined && hit.seq === seq && Date.now() - hit.at < CACHE_TTL_MS) {
        return Promise.resolve({ ...hit.value, cached: true })
      }
      const running = inflight.get(sessionId)
      if (running !== undefined) return running
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
      const run = predict(child, sessionId, controller.signal)
        .then((value) => {
          cache.set(sessionId, { seq, at: Date.now(), value })
          return value
        })
        .finally(() => {
          clearTimeout(timer)
          inflight.delete(sessionId)
        })
      inflight.set(sessionId, run)
      return run
    }

    child.effect(() => () => {
      cache.clear()
      inflight.clear()
    }, 'conversation-predictions: clear prediction cache')

    child.effect(() => child.webServer.register({
      kind: 'exact',
      path: ROUTE_PATH,
      auth: 'required',
      handler: async (req, res, peer) => {
        if (rejected(child, req, res, peer)) return
        if (req.method !== 'POST') {
          res.statusCode = 405
          res.setHeader('allow', 'POST')
          res.end()
          return
        }
        const body = await readBoundedBody(req)
        const parsed = body === null ? null : parsePredictBody(body)
        if (parsed === null) {
          sendJson(res, 400, { error: 'BAD_REQUEST' })
          return
        }
        const session = child.get('sessions')?.get(parsed.sessionId)
        const seq = typeof session?.seq === 'number' ? session.seq : -1
        try {
          const value = await cachedOrRun(parsed.sessionId, seq)
          sendJson(res, 200, value)
        } catch (error) {
          sendJson(res, 200, {
            text: '',
            error: typeof error?.code === 'string' ? error.code : 'FAILED',
          })
        }
      },
    }), `conversation-predictions: POST ${ROUTE_PATH}`)
  })
}
