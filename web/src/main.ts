import "./styles.css";
import type { Socket } from "socket.io-client";
import { api, auth, ApiError, type DocumentDetail, type RoomDetail, type RoomSummary, type Role, type User, type Version } from "./api";
import { colorFor, connectSocket, DocSession, type Presence, type SyncStatus } from "./collab";
import { editorTheme, LANGUAGES, monaco, monacoLanguage } from "./monaco";

const app = document.querySelector<HTMLDivElement>("#app")!;

const state = {
  user: null as User | null,
  socket: null as Socket | null,
  rooms: [] as RoomSummary[],
  room: null as RoomDetail | null,
  doc: null as DocumentDetail | null,
  role: null as Role | null,
  session: null as DocSession | null,
  editor: null as monaco.editor.IStandaloneCodeEditor | null,
  showHistory: false
};

// ---------- helpers ----------

function esc(value: string) {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function $(selector: string) {
  return app.querySelector<HTMLElement>(selector)!;
}

function initials(name: string) {
  return name
    .split(/\s+/)
    .map((part) => part[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

function timeAgo(iso: string) {
  const seconds = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
}

let toastTimer: number | undefined;
function toast(message: string, kind: "info" | "error" = "info") {
  let el = document.querySelector<HTMLDivElement>(".toast");
  if (!el) {
    el = document.createElement("div");
    el.className = "toast";
    document.body.append(el);
  }
  el.textContent = message;
  el.dataset.kind = kind;
  el.classList.add("show");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el!.classList.remove("show"), 2600);
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Something went wrong";
}

async function guard<T>(work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      signOut();
      toast("Session expired, please sign in again", "error");
      return undefined;
    }
    toast(errorMessage(error), "error");
    return undefined;
  }
}

function openDialog(html: string, onSubmit: (form: FormData) => Promise<boolean | void>) {
  const dialog = document.createElement("dialog");
  dialog.innerHTML = `<form method="dialog">${html}</form>`;
  document.body.append(dialog);
  const form = dialog.querySelector("form")!;
  form.addEventListener("submit", async (event) => {
    const submitter = (event as SubmitEvent).submitter as HTMLButtonElement | null;
    if (submitter?.value === "cancel") return;
    event.preventDefault();
    if ((await onSubmit(new FormData(form))) !== false) dialog.close();
  });
  dialog.addEventListener("close", () => dialog.remove());
  dialog.showModal();
  return dialog;
}

// ---------- routing: #/r/<roomId>/d/<documentId> lets a second tab open the same doc ----------

function parseRoute() {
  const match = location.hash.match(/^#\/r\/([^/]+)(?:\/d\/([^/]+))?/);
  return { roomId: match?.[1] ?? null, documentId: match?.[2] ?? null };
}

function setRoute(roomId: string | null, documentId: string | null) {
  const hash = roomId ? `#/r/${roomId}${documentId ? `/d/${documentId}` : ""}` : "";
  if (location.hash !== hash) history.replaceState(null, "", hash || location.pathname);
}

// ---------- auth ----------

function renderLogin(mode: "login" | "register" = "login") {
  const isLogin = mode === "login";
  app.innerHTML = `
    <div class="auth">
      <form class="auth-card" id="auth-form">
        <div class="brand"><span class="logo">⌘</span> Cross Desk</div>
        <p class="muted">Real-time collaborative code editor</p>
        ${isLogin ? "" : `<label>Name<input name="name" required minlength="2" autocomplete="name" /></label>`}
        <label>Email<input name="email" type="email" required autocomplete="email" value="${isLogin ? "demo@example.com" : ""}" /></label>
        <label>Password<input name="password" type="password" required minlength="8" autocomplete="${isLogin ? "current-password" : "new-password"}" value="${isLogin ? "Password123!" : ""}" /></label>
        <button class="primary" type="submit">${isLogin ? "Sign in" : "Create account"}</button>
        <p class="muted small">
          ${isLogin ? `No account? <a href="#" id="switch">Register</a>` : `Have an account? <a href="#" id="switch">Sign in</a>`}
        </p>
        ${isLogin ? `<p class="hint">Tip: open a second tab or browser and register another user, then join with invite code <code>demo-room</code> to see live collaboration.</p>` : ""}
      </form>
    </div>`;

  $("#switch").addEventListener("click", (event) => {
    event.preventDefault();
    renderLogin(isLogin ? "register" : "login");
  });

  $("#auth-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.target as HTMLFormElement);
    const email = String(form.get("email"));
    const password = String(form.get("password"));
    const button = (event.target as HTMLFormElement).querySelector("button")!;
    button.disabled = true;
    try {
      const result = isLogin ? await api.login(email, password) : await api.register(String(form.get("name")), email, password);
      auth.token = result.token;
      await startApp(result.user);
    } catch (error) {
      toast(errorMessage(error), "error");
      button.disabled = false;
    }
  });
}

function signOut() {
  closeDocument();
  state.socket?.disconnect();
  state.socket = null;
  state.user = null;
  state.room = null;
  auth.token = null;
  setRoute(null, null);
  renderLogin();
}

// ---------- shell ----------

async function startApp(user: User) {
  state.user = user;
  state.socket?.disconnect();
  state.socket = connectSocket(auth.token!);
  renderShell();
  await loadRooms();

  const route = parseRoute();
  if (route.roomId) {
    await selectRoom(route.roomId, route.documentId);
  } else if (state.rooms[0]) {
    await selectRoom(state.rooms[0].id, null);
  }
}

function renderShell() {
  const user = state.user!;
  app.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="brand"><span class="logo">⌘</span> Cross Desk</div>
        <div class="crumbs" id="crumbs"></div>
        <div class="me">
          <span class="avatar" style="--c:${colorFor(user.id)}">${esc(initials(user.name))}</span>
          <span class="me-name">${esc(user.name)}</span>
          <button class="ghost" id="signout">Sign out</button>
        </div>
      </header>
      <aside class="sidebar">
        <section>
          <div class="section-head"><h3>Rooms</h3><button class="icon" id="new-room" title="New room">＋</button></div>
          <ul class="list" id="rooms"></ul>
          <form class="join" id="join-form">
            <input name="code" placeholder="Invite code" required />
            <button type="submit">Join</button>
          </form>
        </section>
        <section id="room-panel"></section>
      </aside>
      <main class="main" id="main"></main>
    </div>`;

  $("#signout").addEventListener("click", signOut);
  $("#new-room").addEventListener("click", () =>
    openDialog(
      `<h2>New room</h2>
       <label>Name<input name="name" required maxlength="120" autofocus /></label>
       <div class="actions"><button value="cancel" formnovalidate>Cancel</button><button class="primary" type="submit">Create</button></div>`,
      async (form) => {
        const result = await guard(() => api.createRoom(String(form.get("name"))));
        if (!result) return false;
        await loadRooms();
        await selectRoom(result.room.id, null);
      }
    )
  );
  $("#join-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = (event.target as HTMLFormElement).elements.namedItem("code") as HTMLInputElement;
    const result = await guard(() => api.joinRoom(input.value.trim()));
    if (!result) return;
    input.value = "";
    toast(`Joined ${result.room.name}`);
    await loadRooms();
    await selectRoom(result.room.id, null);
  });

  renderMain();
}

async function loadRooms() {
  const result = await guard(() => api.listRooms());
  if (!result) return;
  state.rooms = result.rooms;
  renderRooms();
}

function renderRooms() {
  const list = $("#rooms");
  if (state.rooms.length === 0) {
    list.innerHTML = `<li class="empty">No rooms yet. Create one or join with an invite code.</li>`;
    return;
  }
  list.innerHTML = state.rooms
    .map(
      (room) => `
      <li><button class="item ${room.id === state.room?.id ? "active" : ""}" data-room="${room.id}">
        <span class="item-title">${esc(room.name)}</span>
        <span class="item-meta">${room._count.documents} files · ${room._count.members} members</span>
      </button></li>`
    )
    .join("");
  list.querySelectorAll<HTMLButtonElement>("[data-room]").forEach((button) =>
    button.addEventListener("click", () => selectRoom(button.dataset.room!, null))
  );
}

async function selectRoom(roomId: string, documentId: string | null) {
  const result = await guard(() => api.getRoom(roomId));
  if (!result) {
    setRoute(null, null);
    return;
  }
  state.room = result.room;
  renderRooms();
  renderRoomPanel();

  const target = documentId ?? (state.doc?.roomId === roomId ? state.doc.id : null) ?? result.room.documents[0]?.id ?? null;
  if (target) {
    await openDocument(target);
  } else {
    closeDocument();
    setRoute(roomId, null);
    renderMain();
  }
}

function renderRoomPanel() {
  const room = state.room!;
  const myRole = room.members.find((m) => m.userId === state.user?.id)?.role;
  const canWrite = myRole === "owner" || myRole === "editor";
  $("#room-panel").innerHTML = `
    <div class="section-head"><h3>Files</h3>${canWrite ? `<button class="icon" id="new-doc" title="New file">＋</button>` : ""}</div>
    <ul class="list" id="docs">
      ${
        room.documents.length === 0
          ? `<li class="empty">No files in this room yet.</li>`
          : room.documents
              .map(
                (doc) => `<li><button class="item file ${doc.id === state.doc?.id ? "active" : ""}" data-doc="${doc.id}">
                  <span class="lang-dot" data-lang="${esc(doc.language)}"></span>
                  <span class="item-title">${esc(doc.title)}</span>
                </button></li>`
              )
              .join("")
      }
    </ul>
    <div class="section-head"><h3>Invite</h3></div>
    <button class="invite" id="copy-invite" title="Copy invite code"><code>${esc(room.inviteCode)}</code><span>Copy</span></button>
    <div class="section-head"><h3>Members</h3></div>
    <ul class="members">
      ${room.members
        .map(
          (m) => `<li><span class="avatar sm" style="--c:${colorFor(m.userId)}">${esc(initials(m.user.name))}</span>
            <span class="member-name">${esc(m.user.name)}${m.userId === state.user?.id ? " (you)" : ""}</span>
            <span class="role">${m.role}</span></li>`
        )
        .join("")}
    </ul>`;

  $("#room-panel")
    .querySelectorAll<HTMLButtonElement>("[data-doc]")
    .forEach((button) => button.addEventListener("click", () => openDocument(button.dataset.doc!)));
  $("#copy-invite").addEventListener("click", async () => {
    await navigator.clipboard?.writeText(room.inviteCode).catch(() => undefined);
    toast("Invite code copied");
  });
  app.querySelector("#new-doc")?.addEventListener("click", () =>
    openDialog(
      `<h2>New file</h2>
       <label>File name<input name="title" required maxlength="160" placeholder="index.ts" autofocus /></label>
       <label>Language<select name="language">${LANGUAGES.map((l) => `<option>${l}</option>`).join("")}</select></label>
       <div class="actions"><button value="cancel" formnovalidate>Cancel</button><button class="primary" type="submit">Create</button></div>`,
      async (form) => {
        const result = await guard(() => api.createDocument(room.id, String(form.get("title")), String(form.get("language"))));
        if (!result) return false;
        await selectRoom(room.id, result.document.id);
      }
    )
  );
}

// ---------- document / editor ----------

function closeDocument() {
  state.session?.dispose();
  state.session = null;
  state.editor?.getModel()?.dispose();
  state.editor?.dispose();
  state.editor = null;
  state.doc = null;
  state.role = null;
}

async function openDocument(documentId: string) {
  const result = await guard(() => api.getDocument(documentId));
  if (!result) return;
  closeDocument();
  state.doc = result.document;
  state.role = result.role;
  setRoute(result.document.roomId, documentId);
  renderRoomPanel();
  renderMain();

  const host = $("#editor");
  const model = monaco.editor.createModel("", monacoLanguage(result.document.language));
  const editor = monaco.editor.create(host, {
    model,
    theme: editorTheme(),
    automaticLayout: true,
    fontSize: 14,
    fontFamily: "'JetBrains Mono', 'Cascadia Code', Consolas, monospace",
    minimap: { enabled: true },
    smoothScrolling: true,
    readOnly: result.role === "viewer",
    padding: { top: 12 }
  });
  state.editor = editor;

  const session = new DocSession(state.socket!, result.document.roomId, documentId, editor, model, {
    onStatus: renderStatus,
    onPresence: renderPresence,
    onVersionCreated: () => state.showHistory && loadVersions(),
    onSaved: () => toast("Saved to database")
  });
  state.session = session;

  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => session.save());
}

function renderMain() {
  const main = $("#main");
  const crumbs = $("#crumbs");
  crumbs.innerHTML = state.room ? `<span>${esc(state.room.name)}</span>${state.doc ? `<span class="sep">/</span><span>${esc(state.doc.title)}</span>` : ""}` : "";

  if (!state.room) {
    main.innerHTML = `<div class="placeholder"><h2>Pick or create a room</h2><p class="muted">Rooms hold shared files. Invite others with the room's code.</p></div>`;
    return;
  }
  if (!state.doc) {
    main.innerHTML = `<div class="placeholder"><h2>No file open</h2><p class="muted">Create a file with ＋ in the sidebar.</p></div>`;
    return;
  }

  const readOnly = state.role === "viewer";
  main.innerHTML = `
    <div class="doc-bar">
      <div class="doc-title">
        <strong>${esc(state.doc.title)}</strong>
        <span class="badge">${esc(state.doc.language)}</span>
        ${readOnly ? `<span class="badge warn">read-only</span>` : ""}
        <span class="status" id="status" data-status="connecting"><i></i><span>Connecting…</span></span>
      </div>
      <div class="presence" id="presence"></div>
      <div class="doc-actions">
        <button id="copy-link" title="Copy a link to open this file in another tab or browser">Copy link</button>
        ${readOnly ? "" : `<button id="save" title="Ctrl+S">Save</button><button id="snapshot">Snapshot</button>`}
        <button id="history" class="${state.showHistory ? "on" : ""}">History</button>
      </div>
    </div>
    <div class="workspace">
      <div class="editor" id="editor"></div>
      <aside class="history ${state.showHistory ? "open" : ""}" id="history-panel">
        <div class="section-head"><h3>Versions</h3></div>
        <ul class="list" id="versions"><li class="empty">Loading…</li></ul>
      </aside>
    </div>`;

  $("#copy-link").addEventListener("click", async () => {
    await navigator.clipboard?.writeText(location.href).catch(() => undefined);
    toast("Link copied. Open it in another browser to collaborate");
  });
  app.querySelector("#save")?.addEventListener("click", () => state.session?.save());
  app.querySelector("#snapshot")?.addEventListener("click", async () => {
    try {
      await state.session?.snapshot();
      toast("Snapshot created");
    } catch (error) {
      toast(errorMessage(error), "error");
    }
  });
  $("#history").addEventListener("click", () => {
    state.showHistory = !state.showHistory;
    $("#history").classList.toggle("on", state.showHistory);
    $("#history-panel").classList.toggle("open", state.showHistory);
    if (state.showHistory) void loadVersions();
  });
  if (state.showHistory) void loadVersions();
}

const STATUS_LABEL: Record<SyncStatus, string> = {
  connecting: "Connecting…",
  synced: "All changes synced",
  syncing: "Syncing…",
  offline: "Offline: reconnecting",
  error: "Error"
};

function renderStatus(status: SyncStatus, detail?: string) {
  const el = app.querySelector<HTMLElement>("#status");
  if (!el) return;
  el.dataset.status = status;
  el.querySelector("span")!.textContent = detail && status === "error" ? detail : STATUS_LABEL[status];
  if (status === "error" && detail) toast(detail, "error");
}

function renderPresence(users: Presence[], selfSocketId: string | undefined) {
  const el = app.querySelector<HTMLElement>("#presence");
  if (!el) return;
  el.innerHTML = users
    .map((u) => {
      const self = u.socketId === selfSocketId;
      const where = u.cursor ? ` · Ln ${u.cursor.line}, Col ${u.cursor.column}` : "";
      return `<span class="avatar ${u.typing ? "typing" : ""}" style="--c:${colorFor(u.userId)}" title="${esc(u.name)}${self ? " (you)" : ""}${where}">${esc(initials(u.name))}</span>`;
    })
    .join("");
  el.dataset.count = `${users.length} online`;
}

async function loadVersions() {
  const doc = state.doc;
  if (!doc) return;
  const result = await guard(() => api.listVersions(doc.id));
  const list = app.querySelector<HTMLElement>("#versions");
  if (!result || !list || state.doc?.id !== doc.id) return;

  if (result.versions.length === 0) {
    list.innerHTML = `<li class="empty">No versions yet. Click Snapshot to save one. The server also snapshots every few minutes while people edit.</li>`;
    return;
  }
  list.innerHTML = result.versions
    .map(
      (v) => `<li><button class="item" data-version="${v.id}">
        <span class="item-title">v${v.versionNumber}</span>
        <span class="item-meta">${esc(v.creator.name)} · ${timeAgo(v.createdAt)}</span>
      </button></li>`
    )
    .join("");
  list.querySelectorAll<HTMLButtonElement>("[data-version]").forEach((button) =>
    button.addEventListener("click", () => showVersion(result.versions.find((v) => v.id === button.dataset.version)!))
  );
}

function showVersion(version: Version) {
  const readOnly = state.role === "viewer";
  const dialog = openDialog(
    `<h2>v${version.versionNumber} <span class="muted small">by ${esc(version.creator.name)}, ${new Date(version.createdAt).toLocaleString()}</span></h2>
     <p class="muted small">Left: this version · Right: current file</p>
     <div class="diff" id="diff"></div>
     <div class="actions"><button value="cancel" formnovalidate>Close</button>${readOnly ? "" : `<button class="primary" type="submit">Restore this version</button>`}</div>`,
    async () => {
      state.session?.replaceContent(version.content);
      toast(`Restored v${version.versionNumber} for everyone`);
    }
  );
  dialog.classList.add("wide");

  const language = monacoLanguage(state.doc!.language);
  const original = monaco.editor.createModel(version.content, language);
  const modified = monaco.editor.createModel(state.editor?.getValue() ?? "", language);
  const diff = monaco.editor.createDiffEditor(dialog.querySelector("#diff")!, {
    theme: editorTheme(),
    readOnly: true,
    automaticLayout: true,
    renderSideBySide: true
  });
  diff.setModel({ original, modified });
  dialog.addEventListener("close", () => {
    diff.dispose();
    original.dispose();
    modified.dispose();
  });
}

// ---------- boot ----------

window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => monaco.editor.setTheme(editorTheme()));

async function boot() {
  if (!auth.token) {
    renderLogin();
    return;
  }
  try {
    const { user } = await api.me();
    await startApp(user);
  } catch {
    auth.token = null;
    renderLogin();
  }
}

void boot();
