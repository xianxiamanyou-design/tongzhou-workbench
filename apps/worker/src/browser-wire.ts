import { createHash } from "node:crypto";
import { z } from "zod";

// This protocol only transports data. It never accepts host paths or commands.
export const BROWSER_WIRE_VERSION = 1;
export const MAX_BROWSER_FRAME = 30 * 1024 * 1024;
const safePath = z
  .string()
  .min(1)
  .max(400)
  .refine(
    (s) =>
      !s.startsWith("/") &&
      !/[\\\x00-\x1f:#?%]/.test(s) &&
      s.split("/").every((p) => p !== "" && p !== "." && p !== ".."),
    "Invalid resource path",
  );
const resource = z
  .object({
    path: safePath,
    hash: z.string().regex(/^[a-f0-9]{64}$/),
    base64: z.string().max(3 * 1024 * 1024),
  })
  .strict();
export const browserOpen = z
  .object({
    entry: safePath,
    resources: z.array(resource).min(1).max(500),
    maxActions: z.number().int().min(1).max(60),
    routeMode: z.enum(["files", "spa"]),
  })
  .strict();
export const browserEnvelope = z
  .object({
    protocol: z.literal(BROWSER_WIRE_VERSION),
    runId: z.guid(),
    sequence: z.number().int().positive(),
    method: z.enum(["open", "action", "close"]),
    payload: z.unknown(),
  })
  .strict();

export function decodeResources(raw: unknown) {
  const input = browserOpen.parse(raw);
  const seen = new Set<string>();
  let total = 0;
  const resources = input.resources.map((item) => {
    if (seen.has(item.path)) throw Error("Duplicate resource");
    seen.add(item.path);
    const bytes = Buffer.from(item.base64, "base64");
    if (bytes.toString("base64") !== item.base64) throw Error("Invalid base64");
    if (bytes.length > 2 * 1024 * 1024) throw Error("Resource exceeds 2 MiB");
    total += bytes.length;
    if (total > 20 * 1024 * 1024) throw Error("Resources exceed 20 MiB");
    if (createHash("sha256").update(bytes).digest("hex") !== item.hash)
      throw Error("Resource hash mismatch");
    return { path: item.path, hash: item.hash, bytes };
  });
  if (
    !resources.some((r) => r.path === input.entry && /\.html?$/i.test(r.path))
  )
    throw Error("Entry not in manifest");
  return { ...input, resources };
}

/** Bound bytes before decoding/parsing; handles split UTF-8 and multiple frames. */
export class BrowserFrames {
  private pending = Buffer.alloc(0);
  constructor(private limit = MAX_BROWSER_FRAME) {}
  push(chunk: Buffer): unknown[] {
    const output: unknown[] = [];
    let offset = 0;
    while (offset < chunk.length) {
      const end = chunk.indexOf(10, offset);
      const part = chunk.subarray(offset, end < 0 ? chunk.length : end);
      if (this.pending.length + part.length > this.limit)
        throw Error("Browser frame too large");
      this.pending = Buffer.concat([this.pending, part]);
      if (end < 0) break;
      const line = this.pending;
      this.pending = Buffer.alloc(0);
      if (!line.length) throw Error("Empty browser frame");
      output.push(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line)),
      );
      offset = end + 1;
    }
    return output;
  }
  end() {
    if (this.pending.length) throw Error("Truncated browser frame");
  }
}

export class BrowserSequence {
  private sequence = 0;
  private runId?: string;
  accept(raw: unknown) {
    const value = browserEnvelope.parse(raw);
    if (value.sequence !== this.sequence + 1)
      throw Error("Browser sequence mismatch");
    if (this.runId && value.runId !== this.runId)
      throw Error("Browser run mismatch");
    this.runId = value.runId;
    this.sequence = value.sequence;
    return value;
  }
}
