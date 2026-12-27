// A tiny in-process stand-in for Redis that supports only pub/sub, which is all the
// Socket.IO adapter needs. It lets the multi-server tests run without installing Redis.
// CI sets TEST_REDIS_URL and runs the same tests against the real thing.
import net from "node:net";

type Client = { socket: net.Socket; channels: Set<string>; patterns: Set<string> };

const bulk = (value: Buffer | string) => {
  const data = Buffer.from(value);
  return Buffer.concat([Buffer.from(`$${data.length}\r\n`), data, Buffer.from("\r\n")]);
};
const int = (value: number) => Buffer.from(`:${value}\r\n`);
const array = (items: Buffer[]) => Buffer.concat([Buffer.from(`*${items.length}\r\n`), ...items]);

/** Reads one command (an array of bulk strings) or returns undefined if it is incomplete. */
function readCommand(buffer: Buffer): { args: Buffer[]; rest: Buffer } | undefined {
  let offset = 0;
  const line = () => {
    const end = buffer.indexOf("\r\n", offset);
    if (end < 0) return undefined;
    const text = buffer.toString("latin1", offset, end);
    offset = end + 2;
    return text;
  };
  const header = line();
  if (header === undefined) return undefined;
  const args: Buffer[] = [];
  for (let i = 0; i < Number(header.slice(1)); i++) {
    const size = line();
    if (size === undefined) return undefined;
    const length = Number(size.slice(1));
    if (buffer.length < offset + length + 2) return undefined;
    args.push(buffer.subarray(offset, offset + length));
    offset += length + 2;
  }
  return { args, rest: buffer.subarray(offset) };
}

export async function startMiniRedis() {
  const clients = new Set<Client>();

  function run(client: Client, [name, ...args]: Buffer[]) {
    const { socket } = client;
    const count = () => client.channels.size + client.patterns.size;
    const command = name.toString().toLowerCase();
    switch (command) {
      case "subscribe":
      case "psubscribe":
      case "unsubscribe":
      case "punsubscribe": {
        const set = command.startsWith("p") ? client.patterns : client.channels;
        for (const arg of args) {
          if (command.includes("un")) set.delete(arg.toString());
          else set.add(arg.toString());
          socket.write(array([bulk(command), bulk(arg), int(count())]));
        }
        return;
      }
      case "publish": {
        const [channel, message] = args;
        const target = channel.toString();
        let receivers = 0;
        for (const other of clients) {
          if (other.channels.has(target)) {
            receivers++;
            other.socket.write(array([bulk("message"), bulk(channel), bulk(message)]));
          }
          for (const pattern of other.patterns) {
            // Only the trailing "*" form is needed.
            if (target.startsWith(pattern.replace(/\*$/, ""))) {
              receivers++;
              other.socket.write(array([bulk("pmessage"), bulk(pattern), bulk(channel), bulk(message)]));
            }
          }
        }
        socket.write(int(receivers));
        return;
      }
      case "pubsub": {
        const [, ...channels] = args;
        socket.write(
          array(channels.flatMap((c) => [bulk(c), int([...clients].filter((o) => o.channels.has(c.toString())).length)]))
        );
        return;
      }
      case "ping":
        socket.write("+PONG\r\n");
        return;
      case "info":
        socket.write(bulk("redis_version:7.0.0\r\nloading:0\r\n"));
        return;
      default:
        socket.write("+OK\r\n");
    }
  }

  const server = net.createServer((socket) => {
    const client: Client = { socket, channels: new Set(), patterns: new Set() };
    clients.add(client);
    let pending: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      for (let next = readCommand(pending); next; next = readCommand(pending)) {
        pending = next.rest;
        run(client, next.args);
      }
    });
    socket.on("close", () => clients.delete(client));
    socket.on("error", () => clients.delete(client));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    url: `redis://127.0.0.1:${port}`,
    stop() {
      for (const client of clients) client.socket.destroy();
      server.close();
    }
  };
}
