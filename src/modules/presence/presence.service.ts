import type { Server } from "socket.io";

export type CursorPosition = {
  line: number;
  column: number;
};

export type SelectionRange = {
  anchor: CursorPosition;
  head: CursorPosition;
};

export type PresenceState = {
  userId: string;
  name: string;
  email: string;
  socketId: string;
  roomId: string;
  documentId: string;
  cursor?: CursorPosition;
  selection?: SelectionRange;
  typing?: boolean;
  updatedAt: string;
};

/**
 * Everyone in a channel, on every server. Presence is kept in socket.data, which
 * fetchSockets() collects from the whole cluster.
 */
export async function listPresence(io: Server, channel: string): Promise<PresenceState[]> {
  const sockets = await io
    .in(channel)
    .fetchSockets()
    .catch((error: Error) => {
      console.warn(`Listing only local participants: ${error.message}`);
      return io.local.in(channel).fetchSockets();
    });
  return sockets.flatMap((socket) => socket.data.presence ?? []);
}
