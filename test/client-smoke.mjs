/**
 * Offline smoke test for the Web half: loads the browser module through a fake
 * `window.__ModuleLoader__`, applies it to a fake Client context, and checks
 * the slot registration plus the Tab/Escape guards.
 *
 * Run: node test/client-smoke.mjs
 */
import assert from 'node:assert/strict'

let loaded
globalThis.window = {
  __ModuleLoader__: {
    load(declaration) {
      loaded = declaration
    },
  },
}

await import('../client.js')
assert.equal(loaded.id, '@local/dsh-conversation-predictions')

const ReactStub = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  Fragment: 'fragment',
  useEffect: () => {},
  useLayoutEffect: () => {},
  useRef: (value) => ({ current: value }),
  useState: (value) => [value, () => {}],
}

const module = loaded.factory((name) => {
  assert.equal(name, 'react')
  return ReactStub
})
assert.deepEqual(module.inject, ['slots'])
assert.equal(typeof module.apply, 'function')

const registrations = []
const fixedListeners = []
const effects = []
const ctx = {
  get(name) {
    if (name === 'locale') {
      return {
        register: (ns, dict) => {
          assert.equal(ns, 'conversation-predictions')
          assert.ok(dict.en && dict.zh, 'both dictionaries')
          return () => {}
        },
        bind: () => (key) => key,
      }
    }
    if (name === 'shortcuts') {
      return {
        observeFixedInput: (listener) => {
          fixedListeners.push(listener)
          return () => {}
        },
      }
    }
    return undefined
  },
  effect(fn) {
    effects.push(fn())
    return () => {}
  },
  slots: {
    inject(name, register) {
      assert.equal(name, 'conversation.input.overlay')
      return register()
    },
    register(options, component) {
      registrations.push({ options, component })
      return () => {}
    },
  },
}

module.apply(ctx)
assert.equal(registrations.length, 1)
assert.equal(registrations[0].options.name, 'conversation.input.overlay')
assert.equal(registrations[0].options.id, 'conversation-predictions')
assert.equal(registrations[0].options.locale, 'conversation-predictions')
assert.equal(typeof registrations[0].component, 'function')
assert.equal(fixedListeners.length, 1)

const gesture = (overrides) => ({
  code: 'Tab',
  control: false,
  alt: false,
  shift: false,
  meta: false,
  repeat: false,
  composing: false,
  defaultPrevented: false,
  ...overrides,
})

const target = (isComposer) => ({
  closest: (selector) => (selector === '[data-composer-card]' && isComposer ? {} : null),
})

/** Run one gesture through the listener; returns whether it was consumed. */
const dispatch = (gesturePatch, contextPatch) => {
  let consumed = false
  fixedListeners[0]({
    type: 'keydown',
    gesture: gesture(gesturePatch),
    context: { modal: null, region: 'editable', target: target(true), ...contextPatch },
    consume: () => { consumed = true },
  })
  return consumed
}

// Nothing is mounted, so there is no prediction to accept: never consume.
assert.equal(dispatch({}, {}), false, 'Tab without a prediction must fall through')
// Modifier Tabs, repeats, composition and modal input are left alone.
assert.equal(dispatch({ shift: true }, {}), false)
assert.equal(dispatch({ repeat: true }, {}), false)
assert.equal(dispatch({ composing: true }, {}), false)
assert.equal(dispatch({}, { modal: 'other' }), false)
assert.equal(dispatch({}, { target: target(false) }), false)
// Escape is observed but not consumed, so the host's own Esc stays intact.
assert.equal(dispatch({ code: 'Escape' }, {}), false)
// Malformed fixed input does not throw.
fixedListeners[0]({ type: 'reset' })

console.log('client-smoke: ok')
