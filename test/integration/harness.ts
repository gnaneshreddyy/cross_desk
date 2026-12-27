// Runs real server processes against a test database, and drives them with real sockets.
import { execSync, spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import { io, type Socket } from "socket.io-client";
import * as Y from "yjs";

export const testDatabaseUrl = process.env.TEST_DATABASE_URL;

export function migrateTestDatabase() {
  execSync("npx prisma migrate deploy", { env: { ...process.env, DATABASE_URL: testDatabaseUrl }, stdio: "pipe" });
}

async function freePort() {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

export type TestServer = { url: string; logs: () => string; kill: () => Promise<void> };

export async function startServer(settings: Record<string, string> = {}): Promise<TestServer> {
  const port = await freePort();
  let output = "";
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    env: {
      ...process.env,
      NODE_ENV: "test",
      DATABASE_URL: testDatabaseUrl,
      REDIS_URL: undefined,
      JWT_SECRET: "integration-test-secret-not-for-production",
      AUTOSAVE_DEBOUNCE_MS: "200",
      SNAPSHOT_INTERVAL_MS: "600000",
      ...settings,
      PORT: String(port)
    }
  });
  child.stdout?.on("data", (data) => (output += data));
  child.stderr?.on("data", (data) => (output += data));

  await waitFor(() => {
    if (child.exitCode !== null) throw new Error(`Server exited early:\n${output}`);
    return output.includes("API listening");
  }, 30_000);

  return {
    url: `http://127.0.0.1:${port}`,
    logs: () => output,
    /** Hard kill, like a crash: no shutdown handler gets to run. */
    kill: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once("exit", () => resolve());
        child.kill("SIGKILL");
      })
  };
}

export async function waitFor(check: () => boolean | Promise<boolean>, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await sleep(25);
  }
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function rest<T = any>(server: TestServer, method: string, path: string, token?: string, body?: unknown): Promise<T> {
  const response = await fetch(server.url + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : undefined;
}

let userCount = 0;
export async function createUser(server: TestServer, name: string) {
  const { user, token } = await rest(server, "POST", "/auth/register", undefined, {
    name,
    email: `${name}-${Date.now()}-${userCount++}@example.com`.toLowerCase(),
    password: "Password123!"
  });
  return { id: user.id as string, token: token as string };
}

export async function createFile(server: TestServer, token: string, content = "") {
  const { room } = await rest(server, "POST", "/rooms", token, { name: "Test room" });
  const { document } = await rest(server, "POST", `/rooms/${room.id}/documents`, token, {
    title: "main.ts",
    language: "typescript",
    content
  });
  return { roomId: room.id as string, inviteCode: room.inviteCode as string, documentId: document.id as string };
}

export type Ack = { ok: boolean; message?: string };

/** Behaves like the web client: keeps its own Y.Doc and exchanges updates over Socket.IO. */
export class TestClient {
  readonly ydoc = new Y.Doc();
  readonly socket: Socket;
  users: { userId: string; name: string }[] = [];
  received = 0;

  constructor(
    server: TestServer,
    token: string,
    readonly file: { roomId: string; documentId: string }
  ) {
    this.socket = io(server.url, { auth: { token }, transports: ["websocket"], forceNew: true, reconnection: false });
    this.socket.on("document:sync", ({ state }) => Y.applyUpdate(this.ydoc, Uint8Array.from(state), "remote"));
    this.socket.on("document:update", ({ update }) => {
      this.received++;
      Y.applyUpdate(this.ydoc, Uint8Array.from(update), "remote");
    });
    this.socket.on("presence:list", ({ users }) => (this.users = users));
    this.socket.on("error", () => undefined);
  }

  get text() {
    return this.ydoc.getText("code").toString();
  }

  emit(event: string, payload: unknown): Promise<Ack> {
    return this.socket.timeout(8000).emitWithAck(event, payload);
  }

  async join() {
    const synced = new Promise((resolve) => this.socket.once("document:sync", resolve));
    const ack = await this.emit("room:join", this.file);
    if (!ack.ok) throw new Error(ack.message);
    await synced;
    return this;
  }

  /** Types text at a position and waits for the server to accept it. */
  async type(text: string, at = this.text.length) {
    const before = Y.encodeStateVector(this.ydoc);
    this.ydoc.getText("code").insert(at, text);
    return this.emit("document:update", { ...this.file, update: [...Y.encodeStateAsUpdate(this.ydoc, before)] });
  }

  close() {
    this.socket.close();
  }
}
