# Conversation predictions

A DeepSeek Harness plugin that predicts your next message **inside the
composer** and fills it in with **Tab** — the Codex-style "ghost text, accept
with Tab" interaction, for the Harness Web UI.

When the composer is empty and the turn is idle, the first draft line shows a
faded one-line guess of what you would say next, with a small `Tab` keycap at
the right edge. Press Tab, and the guess becomes your editable draft.

| Light | Dark |
| --- | --- |
| <img src="docs/screenshots/ghost-light.png" alt="Faded prediction on the composer's first line" width="480"> | <img src="docs/screenshots/ghost-dark.png" alt="The same prediction in the dark theme" width="480"> |

Focused (the ghost paints its own caret over the host one) and a long guess that
ellipsizes before the keycap:

| Focused | Long prediction |
| --- | --- |
| <img src="docs/screenshots/ghost-focused.png" alt="Prediction with a blinking caret at the draft position" width="480"> | <img src="docs/screenshots/ghost-ellipsis.png" alt="A long prediction truncated with an ellipsis before the Tab keycap" width="480"> |

## What it does

- **Tab** accepts the prediction: it becomes the draft and you can edit it.
  Focus stays in the composer.
- **Esc** dismisses it; typing (or attaching a file) hides it.
- Tab anywhere else keeps its native focus traversal; the key is consumed only
  while a prediction is on screen and the caret is inside the composer card.
- The guess is one extra model request per idle turn, answered from the tail of
  the current conversation by the profile's default model. Results are cached
  per session and log length for two minutes.

## Install

Requirements: DeepSeek Harness with the Web UI (`dsh web`). Verified on
`0.2.2-rc.5` and `0.4.0-rc.1`. The plugin uses the `webServer`, `connection`, `llm`,
`shortcuts` and `conversation.input.overlay` seams; a Desktop-only profile loads
it without the route and shows nothing.

### From this repository

1. Open the Harness Web UI and click **Plugins** in the left sidebar.
2. Click **Add plugin**, paste the repository address
   `https://github.com/TuZaaaaa/dsh-conversation-predictions` into **Package
   name or address**, and click **Install**. (The dialog also accepts a Git URL
   with a branch or subdirectory, an npm package name, or a path to a local
   directory.)
3. Confirm the row **Conversation predictions** appears under *Installed
   plugins* and its toggle is on.
4. Refresh the page: the client half is part of the boot bundle, so a new
   plugin only shows up after a reload.

### From a local checkout (development)

Click **Add plugin** and paste the absolute path of your clone instead of the
repository address. A directory install is a linked bundle: the profile entry
points at that directory, so client edits are picked up by the client HMR
watcher and a page refresh always loads the latest client file. A Host
(`index.js`) edit is applied by toggling the row off and on in Plugins, or by
restarting `dsh web`.

If you drive DSH from an agent session, the same install is:

```text
plugin_manager { action: "install_bundle", target: "/absolute/path/to/dsh-conversation-predictions" }
```

### Verify

1. Refresh the Web UI and open a session that already has a few turns.
2. Leave the composer empty (no text, no attachments) and do not run a turn.
   After roughly 1.5 s the first line shows the prediction and the `Tab` keycap.
3. Press **Tab** — the guess lands in the composer as normal draft text, without
   sending it; press **Esc** on a fresh guess to dismiss it instead.
4. On an isolated test instance, verify a prediction POST without authentication
   is rejected, and a logged-in request with an untrusted Origin is rejected.

No prediction appears while a turn is running or awaiting your answer, because
the transcript is still moving. The line also stays hidden while the composer
has text, attachments or a slash command, which is exactly when the host does
not render its own placeholder.

### Uninstall

Open **Plugins**, find **Conversation predictions**, and turn its toggle off (or
remove the bundle). Nothing is written outside the plugin; the HTTP route
disappears with the row.

## How it works

The browser half only renders; it never sees provider credentials. After a
1.5 s idle pause it posts `{ sessionId }` to `conversation-predictions/predict`,
which the Host answers behind the WebServer's required-auth route (Host/Origin
check plus the login-token cookie). Only an admitted owner Peer may proceed;
on older Hosts without Peer dispatch, the legacy `connection.requestRejection`
gate is used. If neither is available, the route rejects the request. The Host folds
`session.deriveMessages()` into a short transcript of real human and assistant
turns, then calls `ctx.llm.prepareCall()` + `stream()` on the profile's default
model (`agentDefaultModel.currentSelection()`, falling back to the session's
logged route). It asks for the least reasoning effort the route advertises and a
1200-token output budget, because reasoning tokens are spent from the same
budget. The answer is reduced to one clean line (prefixes, wrapping quotes and a
declared `NONE` answer removed) and cached per session and log length for two
minutes; parallel tabs share one in-flight call.

The Host injects `webServer` and `connection` optionally, so a profile without
the Web host loads the bundle without the route.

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

## Repository layout

| Path | Role |
| --- | --- |
| `index.js` | Host half: the `POST /conversation-predictions/predict` route, transcript tail, model call, cache |
| `client.js` | Web half: the `conversation.input.overlay` occupant, Tab/Esc routing, faded line and keycap |
| `cordis.patch.yml` | Inserts the bundle row into the profile |
| `locale/en.json`, `locale/zh.json` | Plugin Manager title and description |
| `icon.svg` | Original icon |
| `docs/screenshots/` | Captured previews used above |
| `test/host-smoke.mjs`, `test/client-smoke.mjs` | Offline smoke tests for both halves |

Run the tests with a plain Node (no dependencies):

```bash
node test/host-smoke.mjs
node test/client-smoke.mjs
```

## Cost

One auxiliary model request per idle turn, only when the composer is empty, the
page is visible, and the prediction is not already cached for that exact log
length. A reasoning model typically spends a few hundred output tokens on it.
Turning the bundle off stops the requests.

## Limits

- Predictions are guesses. A wrong one costs one keystroke to dismiss.
- The prediction is not selectable (`pointer-events: none`), so it is accepted
  with Tab only — clicking the line still focuses the composer as usual.
- While the suggestion is on screen it covers the composer's placeholder text;
  that placeholder returns as soon as the suggestion is accepted or dismissed.
- Only the Web UI is supported. The Desktop app and terminal clients have no
  composer line to draw on.

## License

MIT — see [LICENSE](LICENSE).
