# SynapseLearn Companion — Browser Extension

A Chrome MV3 side-panel companion for [SynapseLearn](../README.md). Chat
with the same agent from any browser tab, without opening the desktop
app. Independent of the desktop app — talks to the FastAPI backend
directly on `http://localhost:8000`.

## What you get

- **Native browser side panel** — opens to the right of any tab. Toggle
  with the toolbar icon or `Alt+Shift+S`.
- **Same login as the desktop** — log in once in either app; both use
  the same backend JWT, so either login works in both places. The
  extension also auto-picks up the `access_token` cookie the backend
  sets, so a desktop login propagates instantly.
- **Full chat experience** — streaming responses with markdown,
  Thinking panel (with council chips and node activity), recent
  threads sidebar, model picker, backend health pill, logout.
- **Independent of the desktop app** — no Electron process required.
  Just the FastAPI backend running on `localhost:8000` (or wherever
  you point it via Settings).

## Install

### Chrome / Edge / Brave / Arc (any Chromium-based browser)

1. Open the extensions page:
   - Chrome: navigate to `chrome://extensions`
   - Edge: navigate to `edge://extensions`
   - Brave: navigate to `brave://extensions`
2. Enable **Developer mode** (top right toggle).
3. Click **Load unpacked** and select this directory:
   `extensions/synapse/`
4. The Synapse icon appears in the toolbar. Click it to open the
   side panel.
5. (Optional) Pin it: click the extensions jigsaw icon → pin.

### Firefox

Not supported in v1. Firefox uses `sidebar_action` instead of
`chrome.sidePanel` and needs a separate build. See *Future work* below.

## Use

1. Click the toolbar icon (or press `Alt+Shift+S`) — the side panel
   opens on the right edge of the browser.
2. First time only: pick **Sign in** (or **Paste token instead** if
   you already have a JWT from the desktop).
3. Type a question in the composer. `Enter` sends, `Shift+Enter` adds
   a newline.
4. **New chat** (`+` icon) starts a fresh thread.
5. **Sidebar** (`☰` icon) opens the recent-threads drawer.
6. **Settings** (`⚙` icon) lets you change the backend URL or sign out.

## Settings

- **Backend URL** — defaults to `http://localhost:8000`. Change this
  if your FastAPI server runs on a different host or port. Saved
  under `chrome.storage.local.synapseBackend`.
- **Sign out** — clears the local token AND hits `GET /auth/users/logout`
  to clear the backend's cookie (so the desktop app stops picking it up).

## Cross-app login

The companion extension and the desktop app share auth via the same
backend. Concretely:

| Where you log in         | Effect on the extension                                |
|--------------------------|--------------------------------------------------------|
| Desktop app              | Extension picks up the `access_token` cookie automatically; side panel opens already signed in. |
| Extension                | Extension saves token to `chrome.storage.local`. Desktop app does **not** auto-pick it up (Electron's localStorage is isolated from Chrome's). Sign in once on the desktop if you want to use it there too. |
| Either, then logout      | Both sides clear the token and the cookie. |

## How it works

```
┌─────────────────────────┐       ┌─────────────────────────┐
│   Side panel (UI)       │──────▶│  http://localhost:8000  │
│   sidepanel.js          │ HTTPS │  FastAPI                │
│   api.js + session.js   │       │  (same as desktop app)  │
└────────────┬────────────┘       └─────────────────────────┘
             │ Bearer token from chrome.storage
             ▼
┌─────────────────────────┐
│   Service worker        │  watches access_token cookie
│   background.js         │  → mirrors into chrome.storage
└─────────────────────────┘
```

- `manifest.json` — MV3 manifest with `sidePanel`, `cookies`,
  `storage`, `activeTab` permissions and `host_permissions` for the
  backend.
- `background.js` — service worker. Opens the side panel on toolbar
  click. Mirrors the `access_token` cookie from `localhost:8000` into
  `chrome.storage.local` so a desktop login propagates instantly.
- `sidepanel/sidepanel.html` — three views: no-backend / login /
  paste-token / chat.
- `sidepanel/sidepanel.js` — controller: bootstrap, send loop with
  NDJSON streaming, threads sidebar, model picker.
- `sidepanel/api.js` — direct `fetch()` to the backend (no IPC
  bridge like the Electron app).
- `sidepanel/session.js` — JWT helpers backed by `chrome.storage.local`.
- `sidepanel/markdown.js` — verbatim copy of `frontend/markdown.js`.

## Dev loop

1. Edit files in this directory.
2. Open `chrome://extensions` and click the refresh icon on the
   extension card.
3. Close and reopen the side panel (the side panel caches HTML — a
   full reload is the only way to pick up changes).

To debug:
- Service worker: `chrome://extensions` → Service worker → Inspect.
- Side panel: right-click inside the panel → Inspect.

## Limitations (v1)

- No document/YouTube/PDF attachments — composer has no attachment UI.
- No quiz generation or attempt UI.
- No profile / personalisation page.
- No "summarize this tab" / page-context feature yet.
- Backend URL must be reachable from the browser. `localhost:8000`
  works; a remote backend needs the URL set in Settings and the
  backend's CORS config to allow the browser origin (currently
  allows `*`, so any origin works).

See *Future work* in [the plan file](../../.claude/plans/sunny-baking-moler.md)
for what's planned next.

## Regenerating the icons

The toolbar icons are generated from `tools/make_icons.py`. If you
want to tweak the design:

```sh
cd extensions/synapse
python tools/make_icons.py
```

Requires Pillow.

## License

Same as the parent project.