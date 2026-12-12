# Conversation predictions

Inline next-message predictions for the DeepSeek Harness composer, modelled on
the Codex tab-with-accept flow: while the composer is empty the harness writes
its guess on the composer's own first line, and **Tab** turns the guess into
your draft.

## What it does

- When the composer is completely empty, the turn is idle and nothing is being
  sent, the first draft line shows a faint grey prediction where the
  placeholder was, plus a small `Tab` keycap at the right edge.
- **Tab** accepts it: the prediction becomes the draft and you can edit it.
  Focus stays in the composer.
- **Esc** dismisses it; typing (or attaching a file) hides it.
- Tab anywhere else keeps its native focus traversal; the key is consumed only
  while a prediction is on screen and the caret is inside the composer card.

![Prediction on the composer's empty first line](test/artifacts/ghost-light.png)

## Files

| File | Role |
| --- | --- |
| `index.js` | Host half: the `POST /conversation-predictions/predict` route, transcript tail, model call, cache |
| `client.js` | Web half: the `conversation.input.overlay` occupant, Tab/Esc routing, faded line and keycap |
| `cordis.patch.yml` | Inserts the bundle row |
| `locale/en.json`, `locale/zh.json` | Plugin Manager title and description |
| `icon.svg` | Original icon |
| `test/host-smoke.mjs`, `test/client-smoke.mjs` | Offline smoke tests for both halves |
| `test/artifacts/` | Captured previews (light, dark, focused, long text) |

## How it works

The browser half only renders; it never sees provider credentials. After a
1.5 s idle pause it posts `{ sessionId }` to `conversation-predictions/predict`,
which the Host answers behind the composition's `connection` trust fence
(Host/Origin check plus the login-token cookie). The Host folds
`session.deriveMessages()` into a short transcript of real human and assistant
turns, then calls `ctx.llm.prepareCall()` + `stream()` on the profile's default
model (`agentDefaultModel.currentSelection()`, falling back to the session's
logged route). It asks for the least reasoning effort the route advertises and
a 1200-token output budget, because reasoning tokens are spent from the same
budget. The answer is reduced to one clean line (prefixes, wrapping quotes and a
declared `NONE` answer removed) and cached per session and log length for two
minutes; parallel tabs share one in-flight call.

The Host injects `webServer` and `connection` optionally, so a profile without
the Web host (for example Desktop-only) loads the bundle without the route.

### Drawing on the composer line

`conversation.input.overlay` is a zero-height layer at the top edge of the
composer card, so the Web half measures the host's own empty-line placeholder
(`[data-composer-placeholder]`), not a hardcoded offset. That rect already
accounts for the attachment rail, the font-size preference and viewport
changes; a `ResizeObserver` on the card re-measures whenever the card resizes.
The suggestion paints on top of that rect in the card's fill
(`--dsw-specific-input-major`), so the placeholder underneath is hidden, in the
same font and line height, with its own blinking caret when the editor is
focused — because a painted panel would otherwise cover the native caret.

Because the host only renders that placeholder when the draft is empty, has no
attachments and holds no command chip, the suggestion appears exactly then, and
it disappears while an IME composition hides the placeholder.

## Cost

One auxiliary model request per idle turn, only when the composer is empty, the
tab is visible, and the prediction is not already cached for that exact log
length. A reasoning model typically spends a few hundred output tokens on it.
Turning the bundle off stops the requests; disabling or removing the row in
Plugins is enough.

## Install

The directory is installed as a linked bundle in a profile, by **Plugins** >
**Add plugin** or `plugin_manager` with this directory as the target. The
profile entry points at this directory, so client edits are picked up by the
client HMR watcher and a page refresh always loads the latest file. A Host edit
is applied by toggling the row off and on in Plugins (or restarting the server).

## Remove

Disable or remove `@local/dsh-conversation-predictions` in the Plugins page. No
state is written outside the plugin; the route disappears with the row.

## Limits

- Predictions are guesses. A wrong one costs one keystroke to dismiss.
- Nothing is predicted while the turn is running or awaiting your answer,
  because the transcript is still moving; the line appears after the turn
  settles.
- The prediction is not selectable (`pointer-events: none`), so it is accepted
  with Tab only — clicking the line still focuses the composer as usual.
- While the suggestion is on screen it covers the composer's placeholder text;
  that placeholder returns as soon as the suggestion is accepted or dismissed.

## License

MIT — see [LICENSE](LICENSE).
