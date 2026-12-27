# Cross Desk

**A real-time collaborative code editor.** Several people open the same file in the browser and type at the same time. Each person sees the others' edits appear as they type, along with each person's cursor and selection tagged with their name, much like Google Docs but for code, in a VS Code-style editor.

```
 Alice's browser                                      Bob's browser
 ┌──────────────────────────┐                      ┌──────────────────────────┐
 │ main.ts            ● Bob │                      │ main.ts          ● Alice │
 │ 1 export function greet( │   ◀── live edits ──▶ │ 1 export function greet( │
 │ 2   return `Hello, ${na▌ │      cursors, names  │ 2   return `Hello, ${na▌ │
 └──────────────────────────┘                      └──────────────────────────┘
```

The editor is [Monaco](https://microsoft.github.io/monaco-editor/), the editor inside VS Code. Edits are merged with [Yjs](https://yjs.dev), a CRDT library, so two people typing in the same spot never overwrite each other. Edits travel over Socket.IO, and files and their version history are stored in PostgreSQL.

---

## Contents

- [What you can do with it](#what-you-can-do-with-it)
- [How it works](#how-it-works)
- [Tech stack](#tech-stack)
- [Project layout](#project-layout)
- [Run it locally](#run-it-locally)
- [Try the live collaboration](#try-the-live-collaboration)
- [Configuration](#configuration)
- [REST API](#rest-api)
- [Realtime (Socket.IO) events](#realtime-socketio-events)
- [Data model](#data-model)
- [Roles and permissions](#roles-and-permissions)
- [Running several servers](#running-several-servers)
- [Saving, autosave and version history](#saving-autosave-and-version-history)
- [Scripts](#scripts)
- [Deployment](#deployment)
- [Known limitations](#known-limitations)

---

## What you can do with it

- **Sign up and sign in.** Accounts use email and password, and sessions use JWTs.
- **Create rooms.** A room is a shared workspace, like a small project. Every room has an **invite code** you can give to others.
- **Join a room** with its invite code.
- **Create files in a room.** You choose a language (TypeScript, Python, Go, Rust, SQL and more) for syntax highlighting.
- **Edit together, live.** Everyone in the file sees each keystroke as it happens, plus everyone's coloured cursor, selection and name.
- **See who is here.** The editor shows who has the file open and who is typing.
- **Save** with Ctrl+S, or let **autosave** do it once you pause typing.
- **Take snapshots** (versions). The server also takes snapshots on its own every few minutes while people edit.
- **Browse history.** You can compare any version side by side with the current file, then **restore** it for everyone.
- **Use roles.** Each room member is an `owner`, `editor` or `viewer`, and viewers get a read-only editor.

---

## How it works

```mermaid
flowchart LR
  subgraph Browser["Browser (web/)"]
    UI["UI: rooms, files, history<br/>(main.ts)"]
    MON["Monaco editor"]
    YC["Y.Doc (client copy)"]
    UI --- MON
    MON <-- "y-monaco binding" --> YC
  end

  subgraph Server["Backend (src/)"]
    REST["Express REST API<br/>auth · rooms · documents · versions"]
    WS["Socket.IO gateway<br/>(collaboration.gateway.ts)"]
    LIVE["Live Y.Doc per open file<br/>(in memory)"]
    PRES["Presence<br/>(in memory)"]
    WS --> LIVE
    WS --> PRES
  end

  DB[("PostgreSQL<br/>via Prisma")]
  REDIS[("Redis<br/>(optional)")]

  UI -- "HTTP /api/*  (JWT)" --> REST
  YC <-- "WebSocket /socket.io  (JWT)" --> WS
  REST --> DB
  LIVE -- "autosave + snapshots" --> DB
  WS -. "pub/sub between server instances" .- REDIS
```

### What happens when someone types

1. **Opening a file.** The browser loads the file's details over REST, then connects to Socket.IO with its JWT and sends `room:join`.
2. The server checks that the user belongs to the room, loads the file's Yjs state from Postgres into an in-memory `Y.Doc`, and sends it back as `document:sync`. The browser applies it, and Monaco shows the text.
3. **Typing.** Monaco changes the browser's local `Y.Doc` through the `y-monaco` binding. Yjs produces a small binary **update** describing only that change.
4. The browser sends the update as `document:update`. The server checks that the user may write, applies the update to its own `Y.Doc`, and relays it to everyone else in that file.
5. The other browsers apply the update, and their editors change instantly. Yjs is a CRDT, so updates merge correctly in any order and nobody's typing is lost.
6. **Cursors.** Moving the cursor or selecting text sends `presence:update`. The server sends it to everyone in the file, and each editor draws the others' cursors and selections in that person's colour, with their name.
7. **Saving.** After every edit the server restarts a short timer (1.5 s by default). When typing pauses, it writes the merged text and Yjs state to Postgres.

### Where the UI gets its data

The web app always calls its own address: `/api/...` for REST and `/socket.io` for realtime. In development the Vite dev server passes these on to the backend at `localhost:4000`. On Vercel, routing rules in `vercel.json` do the same job. Because of this, the browser never needs to know where the backend lives, and no CORS setup is needed.

---

## Tech stack

| Area | Technology |
|---|---|
| Editor UI | [Monaco Editor](https://microsoft.github.io/monaco-editor/), plain TypeScript (no framework), [Vite](https://vite.dev) |
| Realtime sync | [Yjs](https://yjs.dev) (CRDT), [y-monaco](https://github.com/yjs/y-monaco), [Socket.IO](https://socket.io) |
| Backend | Node.js, [Express](https://expressjs.com), TypeScript (ES modules), run with `tsx` in development |
| Database | PostgreSQL with [Prisma](https://www.prisma.io) ORM and migrations |
| Scaling (optional) | Redis + `@socket.io/redis-adapter` |
| Auth | JWT (`jsonwebtoken`) and bcrypt password hashes |
| Validation | [Zod](https://zod.dev) for REST bodies and socket messages |
| Hardening | `helmet`, CORS, `express-rate-limit` (180 requests/min per IP), gzip compression |
| API docs | Swagger UI at `/docs`, generated by `swagger-jsdoc` |
| Tests | [Vitest](https://vitest.dev), plus an end-to-end smoke script |
| Packaging | Dockerfile, `docker-compose.yml`, `vercel.json` |

---

## Project layout

```
cross_desk/
├── src/                         Backend (Express + Socket.IO)
│   ├── server.ts                Entry point: HTTP server, Socket.IO, graceful shutdown
│   ├── app.ts                   Express app: middleware, /health, routes, /api prefix handling
│   ├── swagger.ts               OpenAPI spec + Swagger UI at /docs
│   ├── config/env.ts            Reads and validates environment variables (Zod)
│   ├── middleware/
│   │   ├── authenticate.ts      Checks the "Authorization: Bearer <jwt>" header
│   │   └── error-handler.ts     Turns errors into JSON responses
│   ├── modules/
│   │   ├── auth/                Register, login, /me, JWT signing and checking
│   │   ├── rooms/               Create/join/list rooms, member roles, remove members
│   │   ├── documents/           Create/list/read/update files; Yjs ↔ text helpers
│   │   ├── collaboration/       ★ Socket.IO gateway + live Y.Doc cache, autosave, auto-snapshots
│   │   ├── presence/            Who is in which file, their cursor/selection/typing
│   │   └── versions/            Create, list and restore version snapshots
│   └── shared/                  Prisma client, permission checks, audit log, helpers
│
├── web/                         Frontend (Vite + Monaco)
│   ├── index.html
│   ├── vite.config.ts           Dev server on :5173, proxies /api and /socket.io to :4000
│   └── src/
│       ├── main.ts              The whole UI: sign-in, room list, file list, toolbar, history, diff
│       ├── collab.ts            ★ One open file's live session: Yjs ⇄ Socket.IO ⇄ Monaco, remote cursors
│       ├── api.ts               REST client; keeps the JWT in sessionStorage
│       ├── monaco.ts            Monaco setup, language workers, supported languages
│       └── styles.css
│
├── prisma/
│   ├── schema.prisma            Database tables (users, rooms, members, documents, versions, audit)
│   ├── migrations/              SQL migrations
│   └── seed.ts                  Demo user, demo room and a demo file
│
├── docs/websocket-events.md     Full message formats for every socket event
├── scripts/smoke.ts             End-to-end check against a running API
├── test/                        Unit tests (Vitest)
├── Dockerfile                   Production image for the backend
├── docker-compose.yml           Postgres + Redis (+ the API) for local use
└── vercel.json                  Vercel setup: "api" and "web" services
```

The two files marked ★ hold the core of the collaboration: [`src/modules/collaboration/`](src/modules/collaboration) on the server and [`web/src/collab.ts`](web/src/collab.ts) in the browser.

---

## Run it locally

### What you need

- **Node.js 22+** (the Docker image uses Node 24).
- **Docker Desktop**, for Postgres and Redis. You can use your own Postgres instead.

### 1. Install

```bash
npm install
npm --prefix web install
```

### 2. Configure

Copy the example environment file and adjust it if needed:

```bash
cp .env.example .env
```

On Windows PowerShell, use `Copy-Item .env.example .env`.

The defaults expect Postgres on `localhost:5432` and Redis on `localhost:6379`. Change `JWT_SECRET` to any long random string.

### 3. Start the database

```bash
docker compose up -d postgres redis
```

### 4. Create the tables and the demo data

```bash
npm run prisma:deploy
npm run prisma:seed
```

### 5. Start the backend and the editor (two terminals)

```bash
# terminal 1: the API on http://localhost:4000
npm run dev

# terminal 2: the editor UI on http://localhost:5173
npm --prefix web run dev
```

Open **http://localhost:5173**.

> Note: `http://localhost:4000` is only the API. Opening it in a browser shows `{"message":"Missing bearer token"}`, which is expected. The editor is on port **5173**.

Useful addresses:

| URL | What it is |
|---|---|
| http://localhost:5173 | The editor (use this) |
| http://localhost:4000/docs | Swagger UI to explore and try the REST API |
| http://localhost:4000/health | Liveness check |
| http://localhost:4000/health/ready | Readiness check (Postgres and Redis) |

### Demo account

`npm run prisma:seed` creates the following:

| | |
|---|---|
| Email | `demo@example.com` |
| Password | `Password123!` |
| Room | "Demo Collaboration Room", invite code **`demo-room`** |
| File | `main.ts` |

### Run everything in Docker instead

```bash
docker compose up --build
```

This starts Postgres, Redis and the API. The API applies migrations on start. You still run the editor with `npm --prefix web run dev`.

---

## Try the live collaboration

1. Open http://localhost:5173 and sign in as the demo user.
2. Open a **second** browser window. A private window or another browser works best, but a second tab also works, because each tab keeps its own login.
3. In the second window, click **Register** and create another user.
4. In the second window, join the room with the invite code **`demo-room`**.
5. Open `main.ts` in both windows and start typing in either one.

You should see each other's text appear live, a coloured cursor with each person's name, and both people in the "who's here" list. Try **Snapshot**, then edit, then open **History** and compare.

---

## Configuration

All settings are environment variables, read and checked in [`src/config/env.ts`](src/config/env.ts). The server refuses to start if a required one is missing or invalid.

| Variable | Required | Default | What it does |
|---|---|---|---|
| `DATABASE_URL` | yes | — | PostgreSQL connection string |
| `JWT_SECRET` | yes | — | Secret used to sign login tokens (at least 24 characters) |
| `JWT_EXPIRES_IN` | no | `7d` | How long a login lasts |
| `PORT` | no | `4000` | API port |
| `NODE_ENV` | no | `development` | `development`, `test` or `production` |
| `REDIS_URL` | no | — | If set, Socket.IO uses Redis so several server instances can share messages. If Redis is unreachable, the server logs a warning and runs without it. |
| `CORS_ORIGIN` | no | `*` | Comma-separated list of allowed browser origins |
| `AUTOSAVE_DEBOUNCE_MS` | no | `1500` | How long after the last edit the server saves to Postgres |
| `DOCUMENT_IDLE_MS` | no | `30000` | How long a file stays in memory after everyone closes it |
| `SNAPSHOT_INTERVAL_MS` | no | `300000` | How often (5 min) the server takes an automatic version of files being edited |

For the web app, `API_URL` changes where the Vite dev server forwards `/api` and `/socket.io`. The default is `http://localhost:4000`.

---

## REST API

Every route except register, login and the health checks needs `Authorization: Bearer <token>`. Routes answer both with and without an `/api` prefix: `/auth/login` and `/api/auth/login` are the same route. The interactive version is at **`/docs`**.

**Auth**

| Method | Path | What it does |
|---|---|---|
| POST | `/auth/register` | Create an account and get a token |
| POST | `/auth/login` | Sign in and get a token |
| GET | `/auth/me` | The signed-in user |

**Rooms**

| Method | Path | What it does |
|---|---|---|
| POST | `/rooms` | Create a room (you become its owner) |
| GET | `/rooms` | Rooms you belong to |
| GET | `/rooms/:roomId` | Room details, members and files |
| POST | `/rooms/join` | Join a room by invite code |
| POST | `/rooms/:roomId/join` | Join a room by its id |
| PATCH | `/rooms/:roomId/members/:userId` | Owner changes a member's role (`editor` / `viewer`) |
| DELETE | `/rooms/:roomId/members/:userId` | Remove a member |

**Documents (files)**

| Method | Path | What it does |
|---|---|---|
| POST | `/rooms/:roomId/documents` | Create a file (title, language, starting content) |
| GET | `/rooms/:roomId/documents` | List files in a room |
| GET | `/documents/:documentId` | A file's content, plus your role |
| PATCH | `/documents/:documentId` | Rename it, change its language or content |

**Versions**

| Method | Path | What it does |
|---|---|---|
| GET | `/documents/:documentId/versions` | List versions |
| POST | `/documents/:documentId/versions` | Take a snapshot now |
| POST | `/documents/:documentId/versions/:versionId/restore` | Restore a version |

**Health:** `GET /health` (is the process up?) and `GET /health/ready` (can it reach Postgres and Redis?).

---

## Realtime (Socket.IO) events

The browser connects to the default Socket.IO namespace and sends its JWT in `auth.token`. Anyone without a valid token is refused. Full message formats are in [docs/websocket-events.md](docs/websocket-events.md).

**Browser → server**

| Event | Meaning |
|---|---|
| `room:join` | "I'm opening this file." The server replies with `document:sync`. |
| `room:leave` | "I've closed this file." |
| `document:update` | A Yjs update (my edit) |
| `document:save` | Save to the database now (Ctrl+S) |
| `presence:update` | My cursor, selection and typing state |
| `presence:cursor` / `presence:selection` / `presence:typing` | One of those fields alone |
| `version:create` | Take a snapshot now |

**Server → browser**

| Event | Meaning |
|---|---|
| `document:sync` | The file's full current state, sent when you join |
| `document:update` | Someone else's edit |
| `document:saved` | The file was saved |
| `presence:list` | Everyone currently in the file |
| `presence:update` | One person's cursor, selection or typing changed |
| `room:user_joined` / `room:user_left` | Someone opened or closed the file |
| `version:created` | A new snapshot exists |
| `error` | Something was refused, such as a viewer trying to edit |

Each open file is its own Socket.IO room named `room:<roomId>:document:<documentId>`, so edits only reach people in that file.

---

## Data model

```mermaid
erDiagram
  User ||--o{ RoomMember : "belongs to rooms"
  User ||--o{ Room : owns
  Room ||--o{ RoomMember : has
  Room ||--o{ Document : contains
  Document ||--o{ DocumentVersion : "has history"
  User ||--o{ DocumentVersion : created

  User { string id string name string email string passwordHash }
  Room { string id string name string inviteCode string ownerId }
  RoomMember { string roomId string userId enum role }
  Document { string id string title string language string content bytes yjsState }
  DocumentVersion { int versionNumber string content bytes yjsState string createdBy }
```

- Each `Document` stores both the **plain text** (`content`, readable over REST) and the **Yjs state** (`yjsState`, the full edit state for merging).
- `DocumentVersion` rows are numbered per file: v1, v2, and so on.
- An `audit_logs` table records important actions, such as joining a room, changing a role or restoring a version.

The schema is in [`prisma/schema.prisma`](prisma/schema.prisma).

---

## Roles and permissions

| | owner | editor | viewer |
|---|:-:|:-:|:-:|
| Open files, see others' cursors, view history | ✅ | ✅ | ✅ |
| Type, save, take snapshots, restore, create files | ✅ | ✅ | ❌ |
| Change members' roles | ✅ | ❌ | ❌ |

- The person who creates a room is its **owner**. People who join with the invite code become **editors**.
- The server checks every request and every socket message against these rules ([`src/shared/permissions.ts`](src/shared/permissions.ts)), so hiding buttons in the UI is not the only protection.

---

## Running several servers

Several backend servers can serve the same file at once when they share `REDIS_URL`. Two layers keep them consistent:

1. **Redis passes edits on immediately.** Each server sends every accepted edit to the others, and a server opening a file asks the others for edits they have not saved yet.
2. **Saving merges instead of overwriting.** A save locks the document row, merges the server's Yjs state with the stored one, and writes the result. Yjs merges edits in any order, so two servers saving at once cannot erase each other's work. If Redis drops a message, the next save picks up the missing edit.

If a server crashes before saving, any other server that has the file open saves its edits. Edits held only by the crashed server's memory are still lost, up to the autosave delay, unless a browser that has them reconnects and sends them again.

The code is in [`collaboration.service.ts`](src/modules/collaboration/collaboration.service.ts), and [`collaboration.test.ts`](test/integration/collaboration.test.ts) tests it with real server processes, including a crash and servers that cannot reach each other.

---

## Saving, autosave and version history

| What | When | Where |
|---|---|---|
| **Live state** | On every keystroke | In the server's memory (one `Y.Doc` per open file) |
| **Autosave** | 1.5 s after the last edit | `documents` row (text + Yjs state) |
| **Manual save** | Ctrl+S / **Save** button | Same |
| **Auto snapshot** | Every 5 min, for files that were edited | A new `document_versions` row |
| **On close** | 30 s after the last person closes the file | Saved, given a snapshot if it changed, then unloaded from memory |
| **Manual snapshot** | **Snapshot** button | Same |
| **On shutdown** | When the server receives SIGINT or SIGTERM | All open files are saved first |

**Restore from the UI** replaces the file's text through Yjs, as a normal edit. Every open editor therefore updates live, and nobody's view breaks.

---

## Scripts

Run these from the repo root:

| Command | What it does |
|---|---|
| `npm run dev` | Start the API with auto-reload (`tsx watch`) |
| `npm run build` / `npm start` | Compile to `dist/` and run the compiled server |
| `npm test` | Unit and integration tests (Vitest). Integration tests are skipped unless `TEST_DATABASE_URL` is set, see below |
| `npm run smoke` | End-to-end check against a running API: registers a user, creates a room and file, connects two socket clients, sends an edit, takes a snapshot and checks the saved text |
| `npm run lint` | ESLint (no `eslint.config.js` exists yet, so this fails until one is added) |
| `npm run prisma:deploy` | Apply database migrations |
| `npm run prisma:migrate` | Create a new migration while developing |
| `npm run prisma:seed` | Create the demo user, room and file |
| `npm run prisma:studio` | Browse the database in a GUI |
| `npm --prefix web run dev` | Start the editor UI |
| `npm --prefix web run build` | Build the editor UI into `web/dist` |

### Integration tests

These start real servers and need an empty Postgres database. Never point them at one with real data.

```bash
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/cross_desk_test npm test
```

On Windows PowerShell, run `$env:TEST_DATABASE_URL = "..."` first, then `npm test`. Set `TEST_REDIS_URL` to use a real Redis; otherwise the tests use a small built-in stand-in. GitHub Actions uses real Postgres and Redis.

---

## Deployment

### Docker (backend)

The `Dockerfile` builds a production image that runs `node dist/server.js` on port 4000. Give it `DATABASE_URL`, `JWT_SECRET` and the other variables, and run `npm run prisma:deploy` against the database once. Then build `web/` with `npm --prefix web run build` and serve `web/dist` from any static host that routes `/api` and `/socket.io` to the backend.

### Vercel

`vercel.json` sets the project up as two Vercel **services** under one domain:

| Service | Folder | Public paths |
|---|---|---|
| `api` | repo root (`src/server.ts`) | `/api/*`, `/socket.io/*` |
| `web` | `web/` (Vite build) | everything else (`/`) |

Set `DATABASE_URL` (a hosted Postgres), `JWT_SECRET` and `CORS_ORIGIN` in the Vercel project. Then run `npm run prisma:deploy` against that database once.

> ⚠️ **Live collaboration will probably not work on Vercel's standard Functions.** They handle one request at a time and don't keep WebSocket connections or memory between requests, while this server needs both. Sign-in, rooms, files, saving and history should work. For live typing, run the backend somewhere that keeps a process running (Railway, Fly.io, Render, a VM; the `Dockerfile` works as is). Alternatively, test Vercel's beta container runtime.

---

## Known limitations

- **Permission changes can take up to 10 seconds on other servers** if Redis is down. Each connection remembers its access for that long. With Redis, or on a single server, changes apply at once.
- **Presence lives in memory.** It resets when the server restarts. The file contents themselves are safe in Postgres.
- **There is no offline editing.** If the connection drops, the status shows "offline" until it reconnects.
- **Large bundle.** Monaco makes the web build fairly big (Vite warns about chunk size). This works, but loading parts of it on demand would speed up the first load.
