// Messages between backend servers, carried by Socket.IO's Redis adapter.
// With a single server (no Redis) every function here is a no-op.
import type { Server } from "socket.io";

let io: Server | undefined;

export function enableCluster(server: Server) {
  io = server;
}

export function broadcastToServers(event: string, ...args: unknown[]) {
  io?.serverSideEmit(event, ...args);
}

/** Asks every other server and returns the replies that arrived; servers that are down are skipped. */
export async function askServers<T>(event: string, ...args: unknown[]): Promise<T[]> {
  if (!io) {
    return [];
  }
  try {
    return (await io.serverSideEmitWithAck(event, ...args)) as T[];
  } catch (error) {
    console.warn(`Not every server answered "${event}": ${error instanceof Error ? error.message : error}`);
    return ((error as { responses?: T[] }).responses ?? []) as T[];
  }
}
