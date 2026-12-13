import { BrowserSession } from "./browser-session.js";
import { BrowserEvidenceBuffer } from "./browser-evidence.js";
import {
  BrowserFrames,
  BrowserSequence,
  decodeResources,
} from "./browser-wire.js";

const frames = new BrowserFrames(),
  sequence = new BrowserSequence();
let session: BrowserSession | undefined;
let ended = false;
let queued = 0;
let chain = Promise.resolve();
const evidence = new BrowserEvidenceBuffer();
const add = evidence.add.bind(evidence);
const terminate = () => {
  if (ended) return;
  ended = true;
  void session?.close().finally(() => process.exit(1));
  setTimeout(() => process.exit(1), 1000).unref();
};
setTimeout(terminate, 10 * 60 * 1000).unref();
process.on("SIGTERM", terminate);
process.stdin.on("end", () => {
  try {
    frames.end();
  } finally {
    terminate();
  }
});
process.stdin.on("error", terminate);
process.stdin.on("data", (chunk: Buffer) => {
  try {
    for (const raw of frames.push(chunk)) {
      if (++queued > 4) throw Error("Too many pending browser commands");
      chain = chain
        .then(async () => {
          const message = sequence.accept(raw);
          let result: unknown;
          try {
            if (ended) throw Error("Browser runner closed");
            if (message.method === "open") {
              if (session) throw Error("Browser already opened");
              const input = decodeResources(message.payload);
              session = new BrowserSession(
                input.resources,
                () => {
                  if (ended) throw Error("Browser runner closed");
                },
                (action, result, passed) =>
                  add({ type: "action", action, result, passed }),
                (result) => add({ type: "blocked", result }),
                (result) => add({ type: "error", result }),
                input.maxActions,
                { backend: "container", routeMode: input.routeMode },
              );
              await session.open(input.entry);
              result = { opened: true };
            } else if (message.method === "action") {
              if (!session) throw Error("Browser not opened");
              result = await session.action(message.payload);
              if ((result as any)?.image) {
                const image: Buffer = (result as any).image;
                if (image.length > 4 * 1024 * 1024)
                  throw Error("Screenshot exceeds 4 MiB");
                result = { imageBase64: image.toString("base64") };
              }
            } else {
              await session?.close();
              ended = true;
              result = { closed: true };
            }
            process.stdout.write(
              JSON.stringify({
                protocol: 1,
                runId: message.runId,
                sequence: message.sequence,
                result,
                evidence: evidence.drain(),
              }) + "\n",
            );
          } catch (e: any) {
            process.stdout.write(
              JSON.stringify({
                protocol: 1,
                runId: message.runId,
                sequence: message.sequence,
                error: String(e.message).slice(0, 2000),
                evidence: evidence.drain(),
              }) + "\n",
            );
          } finally {
            queued--;
          }
          if (ended) process.exit(0);
        })
        .catch(terminate);
    }
  } catch {
    terminate();
  }
});
