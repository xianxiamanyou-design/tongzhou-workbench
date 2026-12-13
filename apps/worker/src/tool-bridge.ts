import { createServer, createConnection, type Socket } from "node:net";
import { mkdtemp, chmod, rm } from "node:fs/promises";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { createWindowsToolPipe, type validateWindowsToolPipeSecurity } from './windows-tool-pipe.js';

const limit = 1024 * 1024;
export function isToolBridgePath(path: string) {
  return process.platform === 'win32' ? /^\\\\\.\\pipe\\tongzhou-tool-[a-f0-9]{32}$/.test(path) :
    /^\/tmp\/relay-mcp-[A-Za-z0-9]+\/bridge\.sock$/.test(path);
}
function readLine(socket: Socket, receive: (value: any) => void) {
  let text = "",
    bytes = 0,
    finished = false;
  const decoder = new StringDecoder("utf8");
  socket.on("error", () => {});
  socket.setTimeout(600000, () => socket.destroy());
  socket.on("data", (data) => {
    if (finished) return socket.destroy();
    bytes += data.length;
    if (bytes > limit) return socket.destroy();
    text += decoder.write(data);
    if (!text.includes("\n")) return;
    finished = true;
    try {
      const [line, tail] = text.split("\n");
      if (tail || text.slice(line.length + 1).length) throw Error();
      receive(JSON.parse(line));
    } catch {
      socket.destroy();
    }
  });
}

/** Private single-run capability. The child never receives a filesystem root. */
export async function createToolBridge(
  tool: (args: unknown) => Promise<unknown>,
) {
  const token = randomBytes(32).toString('hex');
  let active = true;
  const dispatch = async (message: any, reply: (data: string) => void, deny: () => void) => {
    const supplied = typeof message?.token === 'string' ? Buffer.from(message.token) : Buffer.alloc(0);
    if (!active || supplied.length !== token.length || !timingSafeEqual(supplied, Buffer.from(token))) return deny();
    try {
      const result = await tool(message.args);
      if (!active) return deny();
      const output = JSON.stringify({ result });
      if (Buffer.byteLength(output + '\n') > limit) throw Error();
      reply(output);
    } catch {
      if (active) reply(JSON.stringify({ error: '受控工具拒绝或执行失败，请查看平台运行记录' }));
    }
  };
  if (process.platform === 'win32') {
    const pipe = await createWindowsToolPipe(async (line, reply) => {
      let message: unknown;
      try { message = JSON.parse(line); } catch { reply(); return; }
      await dispatch(message, reply, () => reply());
    });
    return { path: pipe.path, token, security: pipe.security,
      revoke() { active = false; pipe.revoke(); },
      async close() { active = false; await pipe.close(); } };
  }
  const directory = await mkdtemp("/tmp/relay-mcp-");
  await chmod(directory, 0o700);
  const path = join(directory, "bridge.sock");
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    if (!active || sockets.size >= 8) return socket.destroy();
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    readLine(socket, message => { void dispatch(message, data => socket.end(data + '\n'), () => { socket.destroy(); }); });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, resolve);
    });
    await chmod(path, 0o600);
  } catch (error) {
    server.close();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    path,
    token,
    security: undefined as ReturnType<typeof validateWindowsToolPipeSecurity> | undefined,
    revoke() {
      active = false;
      for (const socket of sockets) socket.destroy();
    },
    async close() {
      active = false;
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}

export function callToolBridge(
  path: string,
  token: string,
  args: unknown,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let settled = false;
    const fail = () => {
      if (!settled) {
        settled = true;
        reject(Error("工具桥已关闭或授权失效"));
      }
    };
    socket.on("error", fail);
    socket.on("close", fail);
    readLine(socket, (message) => {
      settled = true;
      socket.end();
      if (message.error) reject(Error("受控工具拒绝或执行失败"));
      else resolve(message.result);
    });
    socket.on("connect", () => {
      const data = JSON.stringify({ token, args }) + "\n";
      if (Buffer.byteLength(data) > limit) socket.destroy();
      else socket.write(data);
    });
  });
}
