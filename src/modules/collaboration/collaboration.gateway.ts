import type { DefaultEventsMap, Server, Socket } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import { Redis } from "ioredis";
import type { z } from "zod";
import { env } from "../../config/env.js";
import { verifyToken, type AuthUser } from "../auth/auth.service.js";
import { HttpError } from "../../shared/http-error.js";
import { requireSocketAccess, userChannel, watchMemberships, type Access } from "./access.js";
import { enableCluster } from "./cluster.js";
import {
  applyDocumentUpdate,
  applyReplacementFromServer,
  applyUpdateFromServer,
  closeDocument,
  encodeDocumentState,
  encodeMissingFor,
  onUpdateForLocalClients,
  openDocument,
  roomChannel,
  saveDocumentState,
  toUint8Array
} from "./collaboration.service.js";
import { listPresence, type PresenceState } from "../presence/presence.service.js";
import { createVersion } from "../versions/versions.service.js";
import {
  documentSavePayloadSchema,
  documentUpdatePayloadSchema,
  joinPayloadSchema,
  parseSocketPayload,
  presenceUpdatePayloadSchema,
  versionCreatePayloadSchema
} from "./collaboration.schemas.js";

type SocketData = {
  user: AuthUser;
  access?: Access;
  activeRoom?: { roomId: string; documentId: string; channel: string };
  presence?: PresenceState;
};

export type AuthedSocket = Socket<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, SocketData>;

type Ack = (response: unknown) => void;

export async function configureCollaboration(io: Server) {
  if (env.REDIS_URL) {
    const pubClient = new Redis(env.REDIS_URL, {
      lazyConnect: true,
      connectTimeout: 750,
      maxRetriesPerRequest: 1
    });
    const subClient = pubClient.duplicate();
    const onRedisError = (error: Error) => {
      console.warn(`Redis adapter unavailable: ${error.message}`);
    };
    pubClient.on("error", onRedisError);
    subClient.on("error", onRedisError);

    try {
      await Promise.all([pubClient.connect(), subClient.connect()]);
      await pubClient.ping();
      io.adapter(createAdapter(pubClient, subClient, { requestsTimeout: 2000 }));
      enableCluster(io);
      console.log("Socket.IO Redis adapter enabled");
    } catch (error) {
      console.warn(
        `Socket.IO Redis adapter disabled; running with in-memory realtime only. ${
          error instanceof Error ? error.message : "Redis connection failed"
        }`
      );
      pubClient.disconnect();
      subClient.disconnect();
    }
  }

  io.on("document:update", applyUpdateFromServer);
  io.on("document:replaced", applyReplacementFromServer);
  io.on("document:pull", (documentId: string, stateVector: string, reply: Ack) =>
    reply(encodeMissingFor(documentId, stateVector))
  );
  onUpdateForLocalClients((documentId, update) => {
    io.local.to(documentChannel(documentId)).emit("document:update", { documentId, update: [...update] });
  });
  watchMemberships(io, (socket) => {
    emitSocketError(socket, new HttpError(403, "You no longer have access to this file"));
    leaveActiveRoom(io, socket).catch(console.error);
  });

  io.use(async (socket: AuthedSocket, next) => {
    try {
      const token =
        typeof socket.handshake.auth.token === "string"
          ? socket.handshake.auth.token
          : socket.handshake.headers.authorization?.replace(/^Bearer\s+/i, "");

      if (!token) {
        throw new HttpError(401, "Missing WebSocket token");
      }

      socket.data.user = await verifyToken(token);
      next();
    } catch (error) {
      next(error instanceof Error ? error : new Error("WebSocket authentication failed"));
    }
  });

  io.on("connection", (socket: AuthedSocket) => {
    void socket.join(userChannel(socket.data.user.id));

    /** Validates the payload, runs the handler, and reports the result through the ack. */
    function handle<T>(
      event: string,
      schema: z.ZodType<T>,
      handler: (payload: T) => object | void | Promise<object | void>
    ) {
      socket.on(event, async (raw: unknown, ack?: Ack) => {
        try {
          const result = await handler(parseSocketPayload(schema, raw));
          ack?.({ ok: true, ...result });
        } catch (error) {
          emitSocketError(socket, error, ack);
        }
      });
    }

    // Joining and leaving have several async steps. Running them one at a time keeps a quick
    // disconnect or a second join from leaving a file counted as open forever.
    let roomQueue: Promise<unknown> = Promise.resolve();
    function inOrder(work: () => Promise<void>) {
      const result = roomQueue.then(work);
      roomQueue = result.catch(() => undefined);
      return result;
    }

    handle("room:join", joinPayloadSchema, (payload) =>
      inOrder(async () => {
        const { roomId, documentId } = payload;
        await requireDocumentInRoom(socket, roomId, documentId, "read");
        await leaveActiveRoom(io, socket);
        await openDocument(documentId);

        const { user } = socket.data;
        const channel = roomChannel(roomId, documentId);
        socket.data.activeRoom = { roomId, documentId, channel };
        socket.data.presence = {
          socketId: socket.id,
          userId: user.id,
          name: user.name,
          email: user.email,
          roomId,
          documentId,
          typing: false,
          updatedAt: new Date().toISOString()
        };
        // Join before reading the state, so no update falls between the two.
        await socket.join([channel, documentChannel(documentId)]);

        const state = await encodeDocumentState(documentId);
        socket.emit("document:sync", { documentId, state: [...state] });
        socket.to(channel).emit("room:user_joined", { user: socket.data.presence });
        await emitPresenceList(io, channel);
      })
    );

    socket.on("room:leave", async (_payload: unknown, ack?: Ack) => {
      try {
        await inOrder(() => leaveActiveRoom(io, socket));
        ack?.({ ok: true });
      } catch (error) {
        emitSocketError(socket, error, ack);
      }
    });

    handle("document:update", documentUpdatePayloadSchema, async ({ roomId, documentId, update: raw }) => {
      await requireDocumentInRoom(socket, roomId, documentId, "write");
      const { user } = socket.data;
      const update = toUint8Array(raw);
      await applyDocumentUpdate(documentId, update, user.id);
      socket
        .to(roomChannel(roomId, documentId))
        .emit("document:update", { documentId, update: [...update], userId: user.id });
    });

    handle("document:save", documentSavePayloadSchema, async ({ documentId }) => {
      await requireSocketAccess(socket, documentId, "write");
      const { content } = await saveDocumentState(documentId);
      socket.emit("document:saved", { documentId, content });
    });

    handle("version:create", versionCreatePayloadSchema, async ({ documentId }) => {
      const { roomId } = await requireSocketAccess(socket, documentId, "write");
      const version = await createVersion(documentId, socket.data.user.id, await encodeDocumentState(documentId));
      io.to(roomChannel(roomId, documentId)).emit("version:created", { version });
      return { version };
    });

    const updatePresence = (patch: z.infer<typeof presenceUpdatePayloadSchema>) => {
      const { presence, activeRoom } = socket.data;
      if (presence && activeRoom) {
        socket.data.presence = { ...presence, ...patch, updatedAt: new Date().toISOString() };
        io.to(activeRoom.channel).emit("presence:update", { user: socket.data.presence });
      }
    };
    const { shape } = presenceUpdatePayloadSchema;
    handle("presence:update", presenceUpdatePayloadSchema, updatePresence);
    handle("presence:cursor", shape.cursor.unwrap(), (cursor) => updatePresence({ cursor }));
    handle("presence:selection", shape.selection.unwrap(), (selection) => updatePresence({ selection }));
    handle("presence:typing", shape.typing.unwrap(), (typing) => updatePresence({ typing }));

    socket.on("disconnect", () => {
      inOrder(() => leaveActiveRoom(io, socket)).catch(console.error);
    });
  });
}

const documentChannel = (documentId: string) => `document:${documentId}`;

async function requireDocumentInRoom(socket: AuthedSocket, roomId: string, documentId: string, need: "read" | "write") {
  const access = await requireSocketAccess(socket, documentId, need);
  if (access.roomId !== roomId) {
    throw new HttpError(400, "Document does not belong to room");
  }
}

async function leaveActiveRoom(io: Server, socket: AuthedSocket) {
  const { activeRoom, presence } = socket.data;
  if (!activeRoom) {
    return;
  }
  // Cleared before the first await, so a second call cannot close the document twice.
  socket.data.activeRoom = undefined;
  socket.data.presence = undefined;
  closeDocument(activeRoom.documentId);

  await socket.leave(activeRoom.channel);
  await socket.leave(documentChannel(activeRoom.documentId));
  io.to(activeRoom.channel).emit("room:user_left", { user: presence });
  await emitPresenceList(io, activeRoom.channel);
}

async function emitPresenceList(io: Server, channel: string) {
  io.to(channel).emit("presence:list", { users: await listPresence(io, channel) });
}

function emitSocketError(socket: AuthedSocket, error: unknown, ack?: Ack) {
  const message = error instanceof Error ? error.message : "Realtime operation failed";
  const payload = { ok: false, message };
  socket.emit("error", payload);
  ack?.(payload);
}
