// Document access for sockets. Checking the database for every keystroke is slow, so each
// socket remembers its last answer briefly and forgets it when the membership changes.
import type { RoomRole } from "@prisma/client";
import type { Server } from "socket.io";
import { HttpError } from "../../shared/http-error.js";
import { canWrite, requireDocumentMember } from "../../shared/permissions.js";
import { broadcastToServers } from "./cluster.js";
import type { AuthedSocket } from "./collaboration.gateway.js";

const ACCESS_TTL_MS = 10_000;

export type Access = { documentId: string; roomId: string; role: RoomRole; expiresAt: number };

export const userChannel = (userId: string) => `user:${userId}`;

export async function requireSocketAccess(socket: AuthedSocket, documentId: string, need: "read" | "write") {
  let access = socket.data.access;
  if (!access || access.documentId !== documentId || access.expiresAt < Date.now()) {
    const { document, member } = await requireDocumentMember(socket.data.user.id, documentId);
    access = { documentId, roomId: document.roomId, role: member.role, expiresAt: Date.now() + ACCESS_TTL_MS };
    socket.data.access = access;
  }
  if (need === "write" && !canWrite(access.role)) {
    throw new HttpError(403, "Viewer role cannot modify this document");
  }
  return access;
}

type MembershipListener = (userId: string, roomId: string) => void;
let recheckLocalSockets: MembershipListener = () => undefined;

/** Call after changing or removing a member, so their open sockets on every server notice. */
export function membershipChanged(userId: string, roomId: string) {
  recheckLocalSockets(userId, roomId);
  broadcastToServers("membership:changed", userId, roomId);
}

export function watchMemberships(io: Server, onAccessLost: (socket: AuthedSocket) => void) {
  recheckLocalSockets = (userId, roomId) => {
    for (const socketId of io.of("/").adapter.rooms.get(userChannel(userId)) ?? []) {
      const socket = io.of("/").sockets.get(socketId) as AuthedSocket | undefined;
      if (!socket) {
        continue;
      }
      socket.data.access = undefined;
      const active = socket.data.activeRoom;
      if (active?.roomId === roomId) {
        requireSocketAccess(socket, active.documentId, "read").catch(() => onAccessLost(socket));
      }
    }
  };
  io.on("membership:changed", (userId: string, roomId: string) => recheckLocalSockets(userId, roomId));
}
