import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  TestClient,
  createFile,
  createUser,
  migrateTestDatabase,
  rest,
  sleep,
  startServer,
  testDatabaseUrl,
  waitFor,
  type TestServer
} from "./harness.js";
import { startMiniRedis } from "./mini-redis.js";

describe.skipIf(!testDatabaseUrl)("collaboration across servers", () => {
  const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });
  const clients: TestClient[] = [];
  let redis: { url: string; stop: () => void };
  let a: TestServer;
  let b: TestServer;

  const open = async (server: TestServer, token: string, file: { roomId: string; documentId: string }) => {
    const client = new TestClient(server, token, file);
    clients.push(client);
    return client.join();
  };
  const savedText = async (id: string) => (await prisma.document.findUniqueOrThrow({ where: { id } })).content;

  beforeAll(async () => {
    migrateTestDatabase();
    redis = process.env.TEST_REDIS_URL
      ? { url: process.env.TEST_REDIS_URL, stop: () => undefined }
      : await startMiniRedis();
    [a, b] = await Promise.all([startServer({ REDIS_URL: redis.url }), startServer({ REDIS_URL: redis.url })]);
    expect(a.logs()).toContain("Redis adapter enabled");
    expect(b.logs()).toContain("Redis adapter enabled");
  }, 60_000);

  afterEach(() => {
    for (const client of clients.splice(0)) client.close();
  });

  afterAll(async () => {
    await Promise.all([a?.kill(), b?.kill()]);
    redis?.stop();
    await prisma.$disconnect();
  });

  it("keeps everyone's edits when two servers save the same file", async () => {
    const alice = await createUser(a, "Alice");
    const file = await createFile(a, alice.token);
    const onA = await open(a, alice.token, file);
    const onB = await open(b, alice.token, file);

    for (let i = 0; i < 10; i++) {
      await Promise.all([onA.type(`a${i};`, 0), onB.type(`b${i};`)]);
    }
    await waitFor(() => onA.text === onB.text);
    await sleep(1500);

    const saved = await savedText(file.documentId);
    for (let i = 0; i < 10; i++) {
      expect(saved).toContain(`a${i};`);
      expect(saved).toContain(`b${i};`);
    }
    expect(saved).toBe(onA.text);
  });

  it("gives someone joining another server edits that are not saved yet", async () => {
    const alice = await createUser(a, "Alice");
    const file = await createFile(a, alice.token);
    const onA = await open(a, alice.token, file);
    await onA.type("not saved yet");
    const onB = await open(b, alice.token, file);
    expect(onB.text).toBe("not saved yet");
  });

  it("still merges edits when the servers cannot reach each other", async () => {
    const [c, d] = await Promise.all([startServer(), startServer()]);
    try {
      const alice = await createUser(c, "Alice");
      const file = await createFile(c, alice.token);
      const onC = await open(c, alice.token, file);
      const onD = await open(d, alice.token, file);
      await Promise.all([onC.type("from C;"), onD.type("from D;")]);
      await sleep(1500);
      const saved = await savedText(file.documentId);
      expect(saved).toContain("from C;");
      expect(saved).toContain("from D;");
    } finally {
      await Promise.all([c.kill(), d.kill()]);
    }
  }, 40_000);

  it("saves edits even if the server that received them crashes", async () => {
    const doomed = await startServer({ REDIS_URL: redis.url, AUTOSAVE_DEBOUNCE_MS: "60000" });
    const alice = await createUser(a, "Alice");
    const file = await createFile(a, alice.token);
    const onA = await open(a, alice.token, file);
    const onDoomed = await open(doomed, alice.token, file);
    await onDoomed.type("survives");
    await waitFor(() => onA.text === "survives");
    await doomed.kill();
    await waitFor(async () => (await savedText(file.documentId)) === "survives");
  }, 40_000);

  it("lists people connected to every server", async () => {
    const alice = await createUser(a, "Alice");
    const bob = await createUser(a, "Bob");
    const file = await createFile(a, alice.token);
    await rest(a, "POST", "/rooms/join", bob.token, { inviteCode: file.inviteCode });
    const onA = await open(a, alice.token, file);
    const onB = await open(b, bob.token, file);
    const names = (client: TestClient) => client.users.map((user) => user.name).sort().join();
    await waitFor(() => names(onA) === "Alice,Bob" && names(onB) === "Alice,Bob");
  });

  it("applies a REST restore to open editors without breaking sync", async () => {
    const alice = await createUser(a, "Alice");
    const file = await createFile(a, alice.token, "original");
    const { version } = await rest(a, "POST", `/documents/${file.documentId}/versions`, alice.token);
    const onA = await open(a, alice.token, file);
    const onB = await open(b, alice.token, file);
    await onA.type(" changed");
    await waitFor(() => onB.text === "original changed");

    const { document } = await rest(a, "POST", `/documents/${file.documentId}/versions/${version.id}/restore`, alice.token);
    expect(document.content).toBe("original");
    await waitFor(() => onA.text === "original" && onB.text === "original");
    await onB.type("!");
    await waitFor(() => onA.text === "original!");
    await waitFor(async () => (await savedText(file.documentId)) === "original!");
  });

  it("snapshots the live text, not the last autosave", async () => {
    const alice = await createUser(a, "Alice");
    const file = await createFile(a, alice.token);
    const onA = await open(a, alice.token, file);
    await onA.type("just typed");
    const { version } = await rest(a, "POST", `/documents/${file.documentId}/versions`, alice.token);
    expect(version.content).toBe("just typed");
  });

  it("rejects updates that name a room the file is not in", async () => {
    const alice = await createUser(a, "Alice");
    const mallory = await createUser(a, "Mallory");
    const victim = await createFile(a, alice.token);
    const own = await createFile(a, mallory.token);
    const attacker = await open(a, mallory.token, own);
    const ack = await attacker.emit("document:update", { roomId: victim.roomId, documentId: own.documentId, update: [0, 0] });
    expect(ack.ok).toBe(false);
  });

  it("stops a demoted member from editing, on every server", async () => {
    const alice = await createUser(a, "Alice");
    const bob = await createUser(a, "Bob");
    const file = await createFile(a, alice.token);
    await rest(a, "POST", "/rooms/join", bob.token, { inviteCode: file.inviteCode });
    const onB = await open(b, bob.token, file);
    expect((await onB.type("ok")).ok).toBe(true);
    await rest(a, "PATCH", `/rooms/${file.roomId}/members/${bob.id}`, alice.token, { role: "viewer" });
    await waitFor(async () => !(await onB.type("x")).ok, 2000);
  });

  it("stops sending a file to someone removed from the room", async () => {
    const alice = await createUser(a, "Alice");
    const bob = await createUser(a, "Bob");
    const file = await createFile(a, alice.token);
    await rest(a, "POST", "/rooms/join", bob.token, { inviteCode: file.inviteCode });
    const onA = await open(a, alice.token, file);
    const onB = await open(b, bob.token, file);
    await rest(a, "DELETE", `/rooms/${file.roomId}/members/${bob.id}`, alice.token);
    await waitFor(() => onA.users.length === 1);
    await onA.type("private");
    await sleep(300);
    expect(onB.received).toBe(0);
  });

  it("does not create versions when nothing changed", async () => {
    const quick = await startServer({ SNAPSHOT_INTERVAL_MS: "300" });
    try {
      const alice = await createUser(quick, "Alice");
      const file = await createFile(quick, alice.token);
      const client = await open(quick, alice.token, file);
      await client.type("one edit");
      await sleep(1800);
      expect(await prisma.documentVersion.count({ where: { documentId: file.documentId } })).toBe(1);
    } finally {
      await quick.kill();
    }
  }, 40_000);

  it("unloads a file after everyone leaves, and saves it first", async () => {
    const server = await startServer({ DOCUMENT_IDLE_MS: "200", AUTOSAVE_DEBOUNCE_MS: "60000" });
    const live = async () => (await rest(server, "GET", "/health")).liveDocuments;
    try {
      const alice = await createUser(server, "Alice");
      const file = await createFile(server, alice.token);
      const client = await open(server, alice.token, file);
      await client.type("bye");
      expect(await live()).toBe(1);
      client.close();
      await waitFor(async () => (await live()) === 0);
      expect(await savedText(file.documentId)).toBe("bye");
    } finally {
      await server.kill();
    }
  }, 40_000);
});
