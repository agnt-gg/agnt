/**
 * Loopback hub that connects each relay process (started by agy as an MCP
 * server) to the AGNT model turn whose tools it serves.
 *
 * Frames are newline-delimited JSON. Relay → hub: hello, list, call.
 * Hub → relay: hello_ok, list_result, call_result, tools_changed.
 */
import net from 'node:net';
import crypto from 'node:crypto';
import { createInterface } from 'node:readline';

export class ToolRelayHub {
  constructor() {
    this.server = null;
    this.port = null;
    this.listening = null;
    this.channels = new Map();
  }

  ensureListening() {
    if (this.listening) return this.listening;
    this.listening = new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.#onSocket(socket));
      server.on('error', (error) => {
        this.listening = null;
        reject(error);
      });
      server.listen(0, '127.0.0.1', () => {
        this.server = server;
        this.port = server.address().port;
        server.unref();
        resolve(this.port);
      });
    });
    return this.listening;
  }

  /**
   * @param {{ listTools: () => object[], callTool: (name: string, args: object) => Promise<{text: string, isError?: boolean}> }} handlers
   */
  async openChannel(handlers) {
    const port = await this.ensureListening();
    const key = crypto.randomBytes(24).toString('hex');
    const channel = { key, handlers, sockets: new Set() };
    this.channels.set(key, channel);
    return {
      key,
      port,
      notifyToolsChanged: () => {
        for (const socket of channel.sockets) socket.write(JSON.stringify({ type: 'tools_changed' }) + '\n');
      },
      close: () => {
        this.channels.delete(key);
        for (const socket of channel.sockets) socket.destroy();
        channel.sockets.clear();
      },
    };
  }

  close() {
    for (const channel of this.channels.values()) {
      for (const socket of channel.sockets) socket.destroy();
      channel.sockets.clear();
    }
    this.channels.clear();
    if (this.server) {
      const server = this.server;
      this.server = null;
      this.port = null;
      this.listening = null;
      return new Promise((resolve) => server.close(() => resolve()));
    }
    return Promise.resolve();
  }

  #findChannel(presentedKey) {
    if (typeof presentedKey !== 'string' || presentedKey.length !== 48) return null;
    const presented = Buffer.from(presentedKey);
    for (const [key, channel] of this.channels) {
      if (crypto.timingSafeEqual(Buffer.from(key), presented)) return channel;
    }
    return null;
  }

  #onSocket(socket) {
    let channel = null;
    const send = (frame) => socket.write(JSON.stringify(frame) + '\n');
    const helloTimer = setTimeout(() => socket.destroy(), 10_000);
    const rl = createInterface({ input: socket });
    rl.on('error', () => {});
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(helloTimer);
      rl.close();
      channel?.sockets.delete(socket);
    });
    rl.on('line', async (line) => {
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        socket.destroy();
        return;
      }
      if (!channel) {
        channel = frame.type === 'hello' ? this.#findChannel(frame.key) : null;
        clearTimeout(helloTimer);
        if (!channel) {
          socket.destroy();
          return;
        }
        channel.sockets.add(socket);
        send({ type: 'hello_ok' });
        return;
      }
      if (frame.type === 'list') {
        send({ type: 'list_result', id: frame.id, tools: channel.handlers.listTools() });
      } else if (frame.type === 'call') {
        try {
          const result = await channel.handlers.callTool(frame.name, frame.arguments ?? {});
          const images = (Array.isArray(result?.images) ? result.images : [])
            .filter((image) => typeof image?.data === 'string' && typeof image?.mimeType === 'string')
            .map(({ data, mimeType }) => ({ data, mimeType }));
          send({ type: 'call_result', id: frame.id, text: String(result?.text ?? ''), isError: Boolean(result?.isError), images });
        } catch (error) {
          send({ type: 'call_result', id: frame.id, text: String(error?.message || error), isError: true });
        }
      }
    });
  }
}

let sharedHub = null;

export function getSharedToolRelayHub() {
  if (!sharedHub) sharedHub = new ToolRelayHub();
  return sharedHub;
}
