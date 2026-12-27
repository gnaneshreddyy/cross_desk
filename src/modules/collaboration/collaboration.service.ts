// Live documents: the in-memory Y.Doc behind every open file.
//
// Several servers can hold the same file at once. They stay consistent in two layers:
//  1. Every accepted update is sent to the other servers right away (needs Redis).
//  2. Saving merges with what is in Postgres, under a row lock, instead of overwriting it.
// Layer 1 gives low latency. Layer 2 is what guarantees no edit is lost: Yjs updates merge
// in any order, so a message Redis drops is picked up at the next save.
import type { Prisma } from "@prisma/client";
import * as Y from "yjs";
import { prisma } from "../../shared/prisma.js";
import { env } from "../../config/env.js";
import { loadStoredState } from "../documents/document-state.js";
import { createVersion } from "../versions/versions.service.js";
import { askServers, broadcastToServers } from "./cluster.js";

type LiveDocument = {
  id: string;
  ydoc: Y.Doc;
  loaded: Promise<unknown>;
  /** Sockets on this server that have the file open. */
  connections: number;
  dirty: boolean;
  saveTimer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  snapshotTimer?: NodeJS.Timeout;
  /** Who last edited since the previous automatic snapshot; undefined if nobody did. */
  editedBy?: string;
};

// Transaction origins, used to tell where a change to a live Y.Doc came from.
const FROM_DATABASE = Symbol("database");
const FROM_SERVER = Symbol("server");

const SAVE_RETRY_MS = 5_000;

const liveDocuments = new Map<string, LiveDocument>();

type UpdateListener = (documentId: string, update: Uint8Array) => void;
let sendToLocalClients: UpdateListener = () => undefined;

/** Registers how updates that did not come from a local socket reach this server's sockets. */
export function onUpdateForLocalClients(listener: UpdateListener) {
  sendToLocalClients = listener;
}

export function liveDocumentCount() {
  return liveDocuments.size;
}

export function roomChannel(roomId: string, documentId: string) {
  return `room:${roomId}:document:${documentId}`;
}

export function toUint8Array(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) {
    return value;
  }

  if (Array.isArray(value)) {
    return Uint8Array.from(value);
  }

  if (typeof value === "string") {
    return Uint8Array.from(Buffer.from(value, "base64"));
  }

  throw new Error("Invalid Yjs update payload");
}

/** Loads the file if needed, then runs `use` synchronously so it cannot be unloaded in between. */
async function withLiveDocument<T>(documentId: string, use: (live: LiveDocument) => T): Promise<T> {
  for (;;) {
    let live = liveDocuments.get(documentId);
    if (!live) {
      live = createLiveDocument(documentId);
      liveDocuments.set(documentId, live);
    }
    await live.loaded;
    if (liveDocuments.get(documentId) === live) {
      return use(live);
    }
  }
}

function createLiveDocument(id: string): LiveDocument {
  const live: LiveDocument = { id, ydoc: new Y.Doc(), loaded: Promise.resolve(), connections: 0, dirty: false };

  // The document is already registered while this runs, so updates from other servers
  // that arrive during loading are merged rather than missed.
  live.loaded = load(live).then(
    () => {
      live.snapshotTimer = setInterval(() => void snapshotIfEdited(live), env.SNAPSHOT_INTERVAL_MS);
      scheduleUnload(live);
    },
    (error) => {
      liveDocuments.delete(id);
      throw error;
    }
  );
  return live;
}

async function load(live: LiveDocument) {
  const stored = await prisma.document.findUniqueOrThrow({ where: { id: live.id } });
  Y.applyUpdate(live.ydoc, loadStoredState(stored), FROM_DATABASE);

  // Another server may have edits it has not saved yet.
  const stateVector = Buffer.from(Y.encodeStateVector(live.ydoc)).toString("base64");
  for (const update of await askServers<string | null>("document:pull", live.id, stateVector)) {
    if (update) {
      Y.applyUpdate(live.ydoc, toUint8Array(update), FROM_SERVER);
    }
  }
}

/** Marks a socket as having the file open, which keeps it in memory. Pair with closeDocument. */
export async function openDocument(documentId: string) {
  await withLiveDocument(documentId, (live) => {
    live.connections++;
    clearTimeout(live.idleTimer);
  });
}

export function closeDocument(documentId: string) {
  const live = liveDocuments.get(documentId);
  if (live) {
    live.connections--;
    scheduleUnload(live);
  }
}

/** Applies an edit made through this server and passes it on to the other servers. */
export async function applyDocumentUpdate(documentId: string, update: Uint8Array, userId: string) {
  await withLiveDocument(documentId, (live) => {
    Y.applyUpdate(live.ydoc, update);
    live.editedBy = userId;
    scheduleSave(live);
    scheduleUnload(live);
  });
  broadcastToServers("document:update", documentId, Buffer.from(update).toString("base64"));
}

/** Another server accepted an edit. Its clients were already told; only our copy needs it. */
export function applyUpdateFromServer(documentId: string, update: string) {
  const live = liveDocuments.get(documentId);
  if (live) {
    Y.applyUpdate(live.ydoc, toUint8Array(update), FROM_SERVER);
    // The other server normally saves this first. Saving later as well covers it crashing.
    scheduleSave(live, env.AUTOSAVE_DEBOUNCE_MS * 3);
  }
}

/** Answers a server that is loading a file: what do we have that it lacks? */
export function encodeMissingFor(documentId: string, stateVector: string) {
  const live = liveDocuments.get(documentId);
  return live ? Buffer.from(Y.encodeStateAsUpdate(live.ydoc, toUint8Array(stateVector))).toString("base64") : null;
}

export async function encodeDocumentState(documentId: string) {
  return withLiveDocument(documentId, (live) => Y.encodeStateAsUpdate(live.ydoc));
}

/**
 * Replaces the whole text as an ordinary edit, so open editors can merge it.
 * Swapping in a separate Y.Doc would leave them with a history they do not share.
 */
export async function replaceDocumentContent(documentId: string, content: string, userId: string) {
  const update = await withLiveDocument(documentId, (live) => {
    const before = Y.encodeStateVector(live.ydoc);
    live.ydoc.transact(() => {
      const text = live.ydoc.getText("code");
      text.delete(0, text.length);
      text.insert(0, content);
    });
    live.editedBy = userId;
    scheduleSave(live);
    scheduleUnload(live);
    return Y.encodeStateAsUpdate(live.ydoc, before);
  });

  sendToLocalClients(documentId, update);
  // Servers holding the file pass this on to their own clients.
  broadcastToServers("document:replaced", documentId, Buffer.from(update).toString("base64"));
  await saveDocumentState(documentId);
}

export function applyReplacementFromServer(documentId: string, update: string) {
  applyUpdateFromServer(documentId, update);
  sendToLocalClients(documentId, toUint8Array(update));
}

export async function saveDocumentState(documentId: string) {
  return withLiveDocument(documentId, async (live) => {
    await save(live);
    return { content: live.ydoc.getText("code").toString() };
  });
}

async function save(live: LiveDocument) {
  clearTimeout(live.saveTimer);
  live.saveTimer = undefined;
  live.dirty = false;

  try {
    const stored = await prisma.$transaction((tx) => mergeIntoDatabase(tx, live));
    // The database may hold edits from another server that never reached us.
    const recovered = applyAndDiff(live.ydoc, stored);
    if (recovered) {
      sendToLocalClients(live.id, recovered);
    }
  } catch (error) {
    scheduleSave(live, SAVE_RETRY_MS);
    throw error;
  }
}

/** Merges our state into the row while holding its lock, and returns the merged state. */
async function mergeIntoDatabase(tx: Prisma.TransactionClient, live: LiveDocument) {
  await tx.$queryRaw`SELECT id FROM documents WHERE id = ${live.id} FOR UPDATE`;
  const row = await tx.document.findUniqueOrThrow({ where: { id: live.id } });

  const merged = new Y.Doc();
  Y.applyUpdate(merged, loadStoredState(row));
  const changed = applyAndDiff(merged, Y.encodeStateAsUpdate(live.ydoc));
  const state = Y.encodeStateAsUpdate(merged);
  const content = merged.getText("code").toString();
  merged.destroy();

  // Skipped when another server already saved the same edits.
  if (changed || !row.yjsState) {
    await tx.document.update({ where: { id: live.id }, data: { content, yjsState: Buffer.from(state) } });
  }
  return state;
}

/** Applies a state and returns just the part that was new, or undefined if there was none. */
function applyAndDiff(ydoc: Y.Doc, state: Uint8Array) {
  let diff: Uint8Array | undefined;
  const capture = (update: Uint8Array) => (diff = update);
  ydoc.on("update", capture);
  Y.applyUpdate(ydoc, state, FROM_DATABASE);
  ydoc.off("update", capture);
  return diff;
}

function scheduleSave(live: LiveDocument, delay = env.AUTOSAVE_DEBOUNCE_MS) {
  live.dirty = true;
  clearTimeout(live.saveTimer);
  live.saveTimer = setTimeout(() => {
    save(live).catch((error) => console.error(`Autosave of ${live.id} failed, will retry`, error));
  }, delay);
}

async function snapshotIfEdited(live: LiveDocument) {
  const userId = live.editedBy;
  if (!userId) {
    return;
  }
  live.editedBy = undefined;
  try {
    await createVersion(live.id, userId, Y.encodeStateAsUpdate(live.ydoc), { skipIfUnchanged: true });
  } catch (error) {
    live.editedBy ??= userId;
    console.error(`Snapshot of ${live.id} failed, will retry`, error);
  }
}

function scheduleUnload(live: LiveDocument) {
  clearTimeout(live.idleTimer);
  if (live.connections === 0) {
    live.idleTimer = setTimeout(() => void unload(live), env.DOCUMENT_IDLE_MS);
  }
}

async function unload(live: LiveDocument) {
  try {
    if (live.dirty) {
      await save(live);
    }
    await snapshotIfEdited(live);
  } catch (error) {
    console.error(`Could not save ${live.id} before unloading, keeping it in memory`, error);
  }

  // Someone may have opened or edited the file while we were saving.
  if (live.connections > 0) {
    return;
  }
  if (live.dirty || live.editedBy) {
    scheduleUnload(live);
    return;
  }
  clearTimeout(live.saveTimer);
  clearTimeout(live.idleTimer);
  clearInterval(live.snapshotTimer);
  liveDocuments.delete(live.id);
  live.ydoc.destroy();
}

/** Saves everything before shutdown. One failure does not stop the others. */
export async function flushAllDocuments() {
  const results = await Promise.allSettled(
    [...liveDocuments.values()].filter((live) => live.dirty).map((live) => save(live))
  );
  for (const result of results) {
    if (result.status === "rejected") {
      console.error("Could not save a document during shutdown", result.reason);
    }
  }
  for (const live of liveDocuments.values()) {
    clearTimeout(live.saveTimer);
    clearTimeout(live.idleTimer);
    clearInterval(live.snapshotTimer);
  }
}
