# Cross Desk web UI

Monaco-based frontend for the collaborative editor backend in the repo root.

```bash
# terminal 1, repo root: the API on :4000
npm run dev

# terminal 2: the UI on :5173 (proxies /api and /socket.io to :4000)
cd web
npm install
npm run dev
```

Open http://localhost:5173 and sign in with the seeded demo account (`npm run prisma:seed`).

To see live collaboration, open the same file in a second tab or another browser. Use **Copy link**
in the toolbar, or register a second user and join with the room's invite code. Each tab keeps its own
login (sessionStorage), so two tabs can be two different users.

- Edits sync through Yjs over Socket.IO; remote cursors and selections show with each user's name.
- **Save** (Ctrl+S) writes the live state to Postgres now; the server also autosaves after a pause.
- **Snapshot** creates a version; **History** lists versions with a diff against the current file.
  Restore is applied as a normal collaborative edit so every open editor stays in sync.

Set `API_URL` to point the dev proxy at a backend other than `http://localhost:4000`.
