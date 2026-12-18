# Wizsper Chat

A standalone, feature-rich real-time chat application with a full admin console, built for **Cloudflare Workers + Durable Objects** with zero external services. Everything — users, sessions, rooms, messages, polls, attachments, reports, settings, and audit logs — lives in one SQLite-backed Durable Object.

> This app lives in `wizsper-chat/` and can run standalone or be served by the main Wizsper Cloudflare Worker from the repository root. In integrated mode the single-file Wizsper app is served at `/`, chat at `/chat/`, admin at `/chat/admin`, and the API/WebSockets at `/api/*`. See [Integrated Wizsper deployment](#integrated-wizsper-deployment).

---

## Features

### Chat
- **Real-time messaging** over WebSockets (Durable Object hibernation API) with optimistic sending, delivery acknowledgement, and automatic reconnect.
- **Rooms**: public channels, password-protected private rooms, direct messages, and admin-created rooms. Users can create their own rooms (configurable).
- **Rich messages**: Markdown-style formatting (**bold**, *italic*, ~~strike~~, `code`, code blocks), auto-linked URLs, `@mentions`, emoji picker, replies with previews, editing, deleting, pinning, copying text, and emoji reactions.
- **Threads without the clutter**: reply previews and pinned-message panel with jump-to-message.
- **Polls**: single- or multiple-choice polls with live results, voter tracking, and vote changes.
- **Attachments**: image and file uploads (stored in Durable Object storage), inline image previews, lightbox, and downloads.
- **Direct messages** with any user.
- **Profiles**: display name, avatar emoji, color, status, bio, password change, and active session management.
- **Presence & typing indicators**, unread counts, read markers, slow mode, room locking, and room export.
- **Global search** across your rooms and pins.
- **Announcements** banner, admin **broadcasts** as live toasts, and moderation notices.
- **Dark / light theme**, responsive layout, keyboard shortcuts, and accessible controls.
- **Hardened rendering**: all user content is escaped; CSP-safe external scripts and styles.
- **Profanity filter** with configurable word list.

### Admin console (`/admin`)
- **Overview**: live stats, 7-day message activity chart, online users, recent admin activity, quick actions.
- **Users**: search, promote/demote admins, mute (with duration), unmute, ban (with reason), unban, force logout. The last admin cannot be demoted.
- **Rooms**: create, edit, lock, change slow mode, set/clear passwords, delete (including DMs).
- **Messages**: search/filter across all rooms, delete, restore, pin/unpin. Live broadcasts to open rooms.
- **Reports**: queue of user-submitted message reports with resolve/dismiss/reopen and optional message deletion.
- **Announcements**: publish persistent banners with severity and expiry, activate/deactivate, delete.
- **Broadcast**: send a one-time toast to every connected user.
- **Settings**: site name, welcome message, registration, maintenance mode, room creation, attachments, polls, size/length limits, slow mode, profanity filter.
- **Audit log**: searchable record of every admin action with pagination.
- **Export**: download a full JSON export of users (without password hashes), rooms, messages, reports, settings, and audit log.
- **Live admin updates** over WebSocket (new reports trigger a badge and refresh).

---

## Requirements

- [Node.js](https://nodejs.org) **22.19 or newer** (required by Wrangler 4)
- A free [Cloudflare account](https://dash.cloudflare.com/sign-up) for deployment
- Windows (PowerShell), macOS, Linux, or WSL

No database, KV, R2, or D1 setup is required.

---

## Quick start (one command)

Open a terminal in this folder (`wizsper-chat/`):

**Windows (PowerShell)**
```powershell
.\setup.ps1
```

**macOS / Linux / WSL**
```bash
bash setup.sh
```

or, with npm on any platform:
```bash
npm run setup
```

The setup script will:
1. Install dependencies (Wrangler) if needed.
2. Generate `.dev.vars` with a strong random `ADMIN_PASSWORD` (or reuse existing credentials in `.dev.vars`).
3. Sync `ADMIN_USERNAME` into `wrangler.toml`.
4. Sign you in to Cloudflare (opens a browser) unless `CLOUDFLARE_API_TOKEN` is set.
5. Upload `ADMIN_PASSWORD` as a Cloudflare Worker secret.
6. Deploy the Worker to `https://<worker-name>.<subdomain>.workers.dev`.
7. Print the chat URL, admin URL, and admin credentials.

> If PowerShell blocks scripts, run:
> `powershell -ExecutionPolicy Bypass -File .\setup.ps1`

### Setup options

```text
node scripts/setup.mjs [options]

  --local, --no-deploy   Configure .dev.vars only; skip Cloudflare login, secret, deploy
  --deploy               Login, upload ADMIN_PASSWORD, deploy (default)
  --no-install           Skip installing npm dependencies
  --no-login             Do not launch interactive `wrangler login`
  --name <name>          Worker name (default: wizsper-chat)
  --username <name>      Admin username (default: admin)
```

Environment variables:
- `CLOUDFLARE_API_TOKEN` — deploy non-interactively using a token instead of `wrangler login`.
- `ADMIN_PASSWORD` — use this password when creating a new `.dev.vars` (otherwise a random one is generated).
- `ADMIN_USERNAME` — admin username when creating a new `.dev.vars`.

Scripts at a glance:

| Command | What it does |
| --- | --- |
| `npm run setup` (or `.\setup.ps1` / `bash setup.sh`) | Configure + upload secret + deploy |
| `npm run setup:local` | Create `.dev.vars` only, for local development |
| `npm run deploy` (or `.\deploy.ps1` / `bash deploy.sh`) | Re-upload secret and deploy again |
| `npm run dev` | Start local dev server on `http://localhost:8787` |
| `npm run tail` | Stream live production logs |
| `npm test` | Run unit tests |
| `npm run check` | Syntax-check all JS/MJS source files |
| `npm run smoke` | Run end-to-end API/WS smoke test against a running instance |

---

## Integrated Wizsper deployment

The repository root contains the integrated Worker and deployment config while keeping this folder usable on its own:

- `worker.js` — routes `/api/*` to the `ChatHub` Durable Object, serves `/chat/`, `/chat/admin`, and chat assets from `wizsper-chat/public/`, redirects legacy `/admin` to `/chat/admin`, and serves the root single-file `index.html` for everything else.
- `wrangler.toml` — root `wizsper` Worker with the `CHAT_HUB` SQLite Durable Object binding, `[assets] directory = "."`, and `run_worker_first = true`.
- `.assetsignore` — publishes only the root `index.html` and the chat public assets (never source, tests, `.dev.vars`, or `node_modules`).
- `_headers` — security headers/CSP for `/chat` and `/chat/*`, with `X-Frame-Options: SAMEORIGIN` and `frame-ancestors 'self'` so the embedded chat iframe works inside Wizsper. The root Wizsper page keeps its existing inline meta CSP (with same-origin frame/connect support for chat) rather than adding a strict response-header CSP.
- `tests/worker.test.mjs` — routing/header unit tests for the integrated Worker.

From the repository root:

```bash
npm run setup:local   # creates root .dev.vars (generated ADMIN_PASSWORD) and installs wrangler
npm run dev           # local Worker: Wizsper /, Chat /chat/, Admin /chat/admin
npm run setup         # configure .dev.vars, upload ADMIN_PASSWORD secret, deploy
npm run deploy        # redeploy and sync the admin secret
npm test              # root Worker routing tests
npm run check         # root Worker + setup/smoke syntax checks
```

The Wizsper UI opens chat from the toolbar button, from the address bar (`wizsper://chat`), or from **Settings → Wizsper Chat**. On `file://` or static hosting without the Worker, the chat page shows setup instructions and lets you save another Chat server URL; the same URL can be configured in Settings. To smoke-test the integrated deployment:

```bash
ADMIN_PASSWORD=your-admin-password npm run smoke
# or against a deployed Worker:
BASE_URL=https://your-worker.workers.dev ADMIN_PASSWORD=... npm run smoke
```

Root `npm run smoke` targets the integrated routes by default (`CHAT_PATH=/chat` is passed via the script's `--integrated` flag and can still be overridden with the `CHAT_PATH` environment variable).

The manual GitHub Actions workflow accepts a `target` input: `integrated` (default) deploys the root Worker; `standalone` deploys only the `wizsper-chat/` Worker.

---

## Local development

```bash
npm run setup:local
npm run dev
```

- Chat: `http://localhost:8787/`
- Admin: `http://localhost:8787/admin`
- Credentials: `ADMIN_USERNAME` / `ADMIN_PASSWORD` from the generated `.dev.vars`.

Local Durable Object SQLite data is stored under `.wrangler/state/`. Delete that folder to reset local data.

### Verify a running instance

With the dev server (or a deployed instance) running:

```powershell
# Windows PowerShell
$env:ADMIN_PASSWORD='your-admin-password'; npm run smoke
```

```bash
# macOS / Linux
ADMIN_PASSWORD=your-admin-password npm run smoke
# remote instance:
BASE_URL=https://your-worker.workers.dev ADMIN_PASSWORD=... npm run smoke
```

The smoke test is safe to run repeatedly and covers auth, WebSockets, messages, reactions, edits, pins, polls, attachments, DMs, private rooms, admin moderation, reports, announcements, broadcasts, settings, audit logs, and export.

---

## Manual setup (without the helper script)

```bash
npm install
cp .dev.vars.example .dev.vars    # edit ADMIN_PASSWORD and ADMIN_USERNAME
npx wrangler login                 # or set CLOUDFLARE_API_TOKEN
npx wrangler secret put ADMIN_PASSWORD
npx wrangler deploy
```

For local dev-only, `.dev.vars` is enough:

```dotenv
ADMIN_USERNAME=admin
ADMIN_PASSWORD=choose-a-long-password
```

`wrangler.toml` already contains:
- Static assets binding (`ASSETS`) pointing at `./public`
- Durable Object binding `CHAT_HUB` → `ChatHub`
- SQLite-backed Durable Object migration (`new_sqlite_classes = ["ChatHub"]`)
- `ADMIN_USERNAME` var

### Optional GitHub Actions deployment

A manual workflow is included at `.github/workflows/deploy-wizsper-chat.yml`. Add three repository secrets — `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, and `ADMIN_PASSWORD` — then run **Deploy Wizsper Chat** from the Actions tab. Choose `target=integrated` (default) for the root Wizsper + `/chat/` Worker, or `target=standalone` for only this folder's Worker. It runs tests, deploys, and syncs the admin password secret.

### Changing the admin password

The admin account is seeded from `ADMIN_PASSWORD` (a Worker secret) and `ADMIN_USERNAME` (a var in `wrangler.toml`). Change it with:

```bash
npx wrangler secret put ADMIN_PASSWORD
npx wrangler deploy        # optional; usually takes effect immediately
```

The console intentionally does not allow changing the bootstrap admin password; sign in with the new password after updating the secret. Other admins can be promoted/demoted from the **Users** tab.

### Worker name / custom domain

- Change the Worker name with `--name my-chat` during setup or edit `name` in `wrangler.toml`.
- To use a custom domain, add a `routes` entry in `wrangler.toml` (for example `routes = [{ pattern = "chat.example.com", custom_domain = true }]`) and redeploy.

---

## Configuration reference

Settings are editable live from **Admin → Settings** and are pushed to connected clients immediately.

| Setting | Default | Notes |
| --- | --- | --- |
| `siteName` | `Wizsper Chat` | Shown on the login screen, header, and page title |
| `welcomeMessage` | Welcome text | Shown in the chat intro/banner |
| `registrationEnabled` | `true` | Allow public sign-ups |
| `maintenanceMode` | `false` | Only admins can sign in/connect when enabled |
| `allowRoomCreation` | `true` | Let members create rooms |
| `allowAttachments` | `true` | Allow file/image uploads (admins bypass restrictions) |
| `maxAttachmentKB` | `256` | 16–1024 KB |
| `allowPolls` | `true` | Allow polls |
| `maxMessageLength` | `2000` | 100–8000 characters |
| `defaultSlowMode` | `0` | Seconds; applied to new rooms |
| `profanityFilterEnabled` | `false` | Enable word filter |
| `profanityWords` | `""` | Comma- or newline-separated; private, never sent in public config |

Default rooms created on first run: **General**, **Gaming**, and **Off Topic**. New users automatically join General.

### Secrets and vars

| Name | Type | Where | Purpose |
| --- | --- | --- | --- |
| `ADMIN_USERNAME` | Var | `wrangler.toml` | Bootstrap admin username (default `admin`) |
| `ADMIN_PASSWORD` | Secret | Worker secret / `.dev.vars` | Bootstrap admin password; `npm run setup` generates one |
| `CLOUDFLARE_API_TOKEN` | CI/env only | Local env or GitHub secret | Non-interactive deploy auth |
| `CLOUDFLARE_ACCOUNT_ID` | CI/env only | Optional / GitHub secret | Account selection for CI deploys |

Never commit `.dev.vars` — it is already in `.gitignore`.

---

## Architecture

```
Browser (chat SPA)          Browser (admin SPA)
   public/index.html           public/admin.html
   public/app.js               public/admin.js
            │                          │
            └──────── HTTP + WS ───────┘
                         │
                 Worker (src/index.js)
                 ├─ /admin, /admin/ → public/admin.html
                 ├─ /api/*          → ChatHub Durable Object (id "global")
                 └─ everything else → static assets (ASSETS binding)
                                        │
                              ChatHub Durable Object
                              (src/hub.js, SQLite storage)
                              users · sessions · rooms · members ·
                              messages · reactions · polls · attachments ·
                              reports · announcements · settings · audit
```

- **`src/index.js`** — tiny Worker router. Forwards `/api/*` to the global `ChatHub` DO, rewrites `/admin` to `admin.html`, and serves static assets from `public/` with security headers (`public/_headers`).
- **`src/hub.js`** — all backend logic in one Durable Object: schema/seed, password hashing (PBKDF2-SHA256, 100k iterations), hashed session tokens, 60-second WebSocket tickets, REST API, WebSocket protocol via the hibernation API (`acceptWebSocket`, `webSocketMessage`, etc.), presence, moderation, admin API, audit log, and export.
- **`src/lib.js`** — shared constants, validators, password / hashing helpers, profanity filter, settings parsing, and JSON helpers.
- **`public/`** — static SPA for chat and admin console (vanilla JS/CSS, no build step). Strict CSP; no inline scripts.
- **`scripts/setup.mjs`** — cross-platform auto-setup/deploy orchestrator used by `setup.ps1`, `setup.sh`, `deploy.ps1`, `deploy.sh`, and npm scripts.
- **`scripts/smoke.mjs`** — comprehensive live end-to-end test.
- **`tests/`** — unit tests for shared library code.

### Data & storage

- All state is stored in the `ChatHub` Durable Object's SQLite storage, including attachment bytes (base64). No D1/R2/KV bindings are needed.
- The same DO survives deployments, so data persists across redeploys.
- Session tokens are stored hashed; sessions last 30 days. Passwords use per-user random salts and PBKDF2-SHA256.
- Attachments are limited by `maxAttachmentKB` (default 256 KB) and checked against allowed MIME types; image previews only render for safe image types.
- WebSocket connections use the Durable Object hibernation API, so idle connections do not keep the DO billed as active.

### Scaling note

This design uses one Durable Object (`idFromName('global')`) for strong consistency and simple deployment, which is ideal for communities up to a moderate size. Very large deployments could shard rooms across multiple Durable Objects by changing the routing in `src/index.js` and the DO id scheme.

---

## Security notes

- **Authentication**: username + password; PBKDF2-SHA256 (100,000 iterations) with per-user salt; random 256-bit session tokens stored only as SHA-256 hashes; 30-day expiry.
- **WebSockets**: short-lived single-use tickets (60 seconds); session bearer token is not placed in WebSocket URLs.
- **Authorization**: every room/message/attachment endpoint checks membership; admin routes require role `admin` and are re-checked from the database on each request.
- **XSS / CSP**: all user-controlled output is escaped or inserted with `textContent`; scripts are external-only under a strict `Content-Security-Policy`; `nosniff` and restrictive `Permissions-Policy` are sent for static assets. Standalone keeps `X-Frame-Options: DENY`; the integrated root Worker uses `X-Frame-Options: SAMEORIGIN` and `frame-ancestors 'self'` so Wizsper can embed chat from the same origin.
- **Moderation tools**: mute, ban, force logout, message delete/restore, pin, reports, audit log. Bans stop new logins and close live sockets; force logout invalidates sessions.
- **Maintenance mode**: blocks non-admin logins and connections.
- **Export** excludes password hashes and salts; only admins can download it.
- **Attachments** are served with `Content-Disposition: attachment` for non-image types and safe MIME validation; non-members of a room/DM cannot fetch its attachments.
- **Public config** (`/api/config`) never exposes the profanity word list or other private settings.
- For production, put the Worker behind HTTPS (`.workers.dev` is HTTPS by default) and use a long random `ADMIN_PASSWORD`.

---

## Admin console guide

1. Open `https://<your-worker>/admin` (or `http://localhost:8787/admin`). In integrated mode open `https://<your-worker>/chat/admin` (or `http://localhost:8787/chat/admin`).
2. Sign in with the `ADMIN_USERNAME` / `ADMIN_PASSWORD` printed by setup.
3. Use the sidebar to switch views:
   - **Overview** — stats, activity, online users, quick actions, export.
   - **Users** — search users; promote/demote, mute/unmute, ban/unban, force logout. You cannot demote yourself or the last admin.
   - **Rooms** — create public/private rooms, edit topic/description/kind, set or clear passwords, slow mode, lock, delete.
   - **Messages** — filter by room or text, delete/restore, pin/unpin.
   - **Reports** — review open reports; resolve/dismiss, optionally deleting the reported message; reopen later.
   - **Announcements** — publish banners with level and optional expiry; toggle active; delete.
   - **Broadcast** — send a live toast to everyone online and see delivery count.
   - **Settings** — update community settings; enabling maintenance mode asks for confirmation.
   - **Audit log** — filter all admin actions by text; paginated history.
4. The topbar connection badge shows whether live admin events are connected. Export all data from the topbar **Export** button.

Keyboard: `Esc` closes the open modal. On small screens, the sidebar opens from the menu button.

---

## Troubleshooting

| Problem | Fix |
| --- | --- |
| PowerShell says scripts are disabled | `powershell -ExecutionPolicy Bypass -File .\setup.ps1` |
| `Node.js 22.19 or newer is required` | Upgrade Node.js from https://nodejs.org (Node 22.19+ or 24 LTS) |
| `npm install` fails | Check network/proxy; run `npm install --no-audit --no-fund` manually |
| Cloudflare login never completes | Run `npx wrangler login` manually, or create an API token and set `CLOUDFLARE_API_TOKEN` |
| Deploy fails with auth/account error | Run `npx wrangler whoami`; for tokens ensure the token has **Workers Scripts: Edit** and **Account: Read** permissions, and set `CLOUDFLARE_ACCOUNT_ID` if needed |
| Admin login says "not configured" | `ADMIN_PASSWORD` secret is missing. Run `npm run deploy` or `npx wrangler secret put ADMIN_PASSWORD`, then retry |
| Admin login rejects the password | Make sure it matches `.dev.vars` locally / the secret in production. Update with `npx wrangler secret put ADMIN_PASSWORD` |
| Port 8787 already in use | `npx wrangler dev --port 8788` |
| Browser shows CSP errors after edits | Keep all scripts/styles external (or update `public/_headers` deliberately); check the browser console |
| Local data reset | Stop `npm run dev`, delete `.wrangler/state`, restart |
| Secret upload fails on first deploy | `npm run setup` retries the secret after the first deploy. If it still fails, run `echo <password> \| npx wrangler secret put ADMIN_PASSWORD` |
| Profanity filter test fails | Ensure the word list contains the exact word; the filter replaces whole words case-insensitively with `*` characters |
| Live features disconnect | The app reconnects automatically; check `npm run tail` for Worker errors |

### Logs and diagnostics

```bash
npm run tail                           # real-time Worker logs
npx wrangler deployments list          # recent deployments
npx wrangler secret list               # confirm ADMIN_PASSWORD is set
```

---

## License / repo context

This app lives under `wizsper-chat/` and can be deployed on its own or integrated with the root Wizsper app through the root `worker.js` / `wrangler.toml` (see [Integrated Wizsper deployment](#integrated-wizsper-deployment)). The root single-file `index.html` still works on its own; the integrated chat page is reachable from Wizsper's toolbar, `wizsper://chat`, and Settings → Wizsper Chat.
