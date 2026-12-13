import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearBackgroundImage, loadBackgroundImage, prepareBackgroundImage, saveBackgroundImage } from "../apps/web/src/background-images";

// Codec and IndexedDB doubles test failure/transaction boundaries here. Actual image
// decoding, browser CSP and durable IndexedDB are covered by browser acceptance.
let decodedSizes: WeakMap<Blob, { width: number; height: number }>;
let decode: ReturnType<typeof vi.fn>, bitmapClose: ReturnType<typeof vi.fn>;
let records: Map<string, unknown>, abortNextWrite: boolean, databaseClose: ReturnType<typeof vi.fn>;
let afterMutationSuccess: (() => void) | undefined;
let outputType: "image/webp" | "image/jpeg";
let encodedBlobs: Blob[];

function joined(...parts: Uint8Array[]) {
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0; for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  return bytes;
}
function chunk(name: string, body: Uint8Array) {
  const bytes = new Uint8Array(body.length + 12), view = new DataView(bytes.buffer);
  view.setUint32(0, body.length); bytes.set(new TextEncoder().encode(name), 4); bytes.set(body, 8);
  return bytes;
}
function png(width: number, height: number) {
  const header = new Uint8Array(13), view = new DataView(header.buffer);
  view.setUint32(0, width); view.setUint32(4, height); header[8] = 8; header[9] = 2;
  return joined(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", new Uint8Array([1])), chunk("IEND", new Uint8Array()));
}
function jpeg(width: number, height: number, metadata = "") {
  const app = new TextEncoder().encode(metadata), appLength = app.length + 2;
  return joined(new Uint8Array([255, 216]), ...(metadata ? [new Uint8Array([255, 225, appLength >>> 8, appLength & 255]), app] : []),
    new Uint8Array([255, 192, 0, 11, 8, height >>> 8, height & 255, width >>> 8, width & 255, 1, 1, 17, 0, 255, 218, 0, 8, 1, 1, 0, 0, 63, 0, 255, 217]));
}
function webp(width: number, height: number) {
  const bytes = new Uint8Array(26), view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("RIFF"), 0); view.setUint32(4, 18, true);
  bytes.set(new TextEncoder().encode("WEBPVP8L"), 8); view.setUint32(16, 5, true); bytes[20] = 47;
  view.setUint32(21, (width - 1) | ((height - 1) << 14), true);
  return bytes;
}
function webpWithMetadata(width: number, height: number) {
  const riffChunk = (name: string, body: Uint8Array) => {
    const bytes = new Uint8Array(8 + body.length + (body.length % 2));
    bytes.set(new TextEncoder().encode(name)); new DataView(bytes.buffer).setUint32(4, body.length, true); bytes.set(body, 8); return bytes;
  };
  const extended = new Uint8Array(10); extended[0] = 0x3c; // alpha and ICC/EXIF/XMP
  extended[4] = width - 1; extended[7] = height - 1;
  const frame = webp(width, height).slice(12); frame[12] |= 0x10; // preserve VP8L alpha bit
  const bytes = joined(webp(width, height).slice(0, 12), riffChunk("VP8X", extended),
    riffChunk("ICCP", new TextEncoder().encode("GENERATED-ICC-PROFILE")),
    riffChunk("EXIF", new TextEncoder().encode("PRIVATE-GPS")), riffChunk("XMP ", new TextEncoder().encode("PRIVATE-AUTHOR")), frame);
  new DataView(bytes.buffer).setUint32(4, bytes.length - 8, true); return bytes;
}
function file(bytes: Uint8Array, width: number, height: number, type = "image/png", name = "我的背景.png") {
  const result = new File([Uint8Array.from(bytes)], name, { type });
  decodedSizes.set(result, { width, height });
  return result;
}
function normalizedImage(width = 2, height = 1, name = "背景.webp") {
  const blob = new Blob([webp(width, height)], { type: "image/webp" });
  decodedSizes.set(blob, { width, height });
  return { blob, width, height, name };
}

function fakeIndexedDB() {
  return {
    open: vi.fn(() => {
      const request: any = {};
      request.result = {
        objectStoreNames: { contains: () => true }, close: databaseClose,
        transaction: (_name: string, mode: string) => {
          const transaction: any = {};
          let canceled = false;
          transaction.abort = () => { canceled = true; queueMicrotask(() => transaction.onabort?.()); };
          const operation = (kind: "get" | "put" | "delete", value: any) => {
            const operationRequest: any = {};
            queueMicrotask(() => {
              operationRequest.result = kind === "get" ? records.get(value) : kind === "put" ? value.userId : undefined;
              operationRequest.onsuccess?.();
              if (mode === "readwrite") afterMutationSuccess?.();
              queueMicrotask(() => {
                if (canceled) return;
                if (mode === "readwrite" && abortNextWrite) {
                  abortNextWrite = false; transaction.onabort?.(); return;
                }
                if (kind === "put") records.set(value.userId, value);
                if (kind === "delete") records.delete(value);
                transaction.oncomplete?.();
              });
            });
            return operationRequest;
          };
          transaction.objectStore = () => ({ get: (key: string) => operation("get", key), put: (record: unknown) => operation("put", record), delete: (key: string) => operation("delete", key) });
          return transaction;
        },
      };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    }),
  };
}

beforeEach(() => {
  decodedSizes = new WeakMap(); records = new Map(); abortNextWrite = false; afterMutationSuccess = undefined; outputType = "image/webp"; encodedBlobs = [];
  bitmapClose = vi.fn(); databaseClose = vi.fn();
  decode = vi.fn(async (blob: Blob) => {
    const size = decodedSizes.get(blob);
    if (!size) throw new Error("bad native decode");
    return { ...size, close: bitmapClose };
  });
  vi.stubGlobal("createImageBitmap", decode);
  vi.stubGlobal("indexedDB", fakeIndexedDB());
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("background images must not use network"); }));
  vi.stubGlobal("document", {
    createElement: vi.fn(() => {
      const canvas = {
        width: 0, height: 0, getContext: () => ({ drawImage: vi.fn() }),
        toBlob(callback: BlobCallback, requestedType: string) {
          const type = requestedType === "image/webp" && outputType === "image/jpeg" ? "image/png" : requestedType;
          const bytes = type === "image/webp" ? webp(canvas.width, canvas.height) : type === "image/jpeg" ? jpeg(canvas.width, canvas.height) : png(canvas.width, canvas.height);
          const blob = new Blob([bytes], { type });
          decodedSizes.set(blob, { width: canvas.width, height: canvas.height }); encodedBlobs.push(blob); callback(blob);
        },
      };
      return canvas;
    }),
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("personal browser background image preparation", () => {
  it("rejects SVG/HTML and arbitrary URLs even with a PNG MIME label before native decoding", async () => {
    for (const text of ["<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>", "<html>bad</html>", "https://example.com/background.png", "url(javascript:alert(1))"]) {
      await expect(prepareBackgroundImage(file(new TextEncoder().encode(text), 1, 1))).rejects.toThrow("PNG、JPEG 或 WebP");
    }
    expect(decode).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  });
  it("rejects empty and >10 MiB sources without decoding them", async () => {
    await expect(prepareBackgroundImage(file(new Uint8Array(), 1, 1))).rejects.toThrow("10 MiB");
    await expect(prepareBackgroundImage(file(new Uint8Array(10 * 1024 * 1024 + 1), 1, 1))).rejects.toThrow("10 MiB");
    expect(decode).not.toHaveBeenCalled();
  });
  it("checks allocation-driving pixel dimensions in PNG, JPEG and WebP before decoding", async () => {
    for (const [bytes, type] of [[png(5000, 5000), "image/png"], [jpeg(5000, 5000), "image/jpeg"], [webp(5000, 5000), "image/webp"]] as const) {
      await expect(prepareBackgroundImage(file(bytes, 5000, 5000, type))).rejects.toThrow("2000 万像素");
    }
    expect(decode).not.toHaveBeenCalled();
  });
  it("rejects truncated PNG chunks, zero dimensions, broken WebP RIFF lengths and inconsistent MIME", async () => {
    const brokenWebp = webp(2, 1); brokenWebp[4] = 255;
    for (const value of [file(png(1, 1).slice(0, -4), 1, 1), file(png(0, 1), 0, 1), file(brokenWebp, 2, 1, "image/webp"), file(png(1, 1), 1, 1, "image/jpeg")]) {
      await expect(prepareBackgroundImage(value)).rejects.toThrow();
    }
    expect(decode).not.toHaveBeenCalled();
  });
  it("rejects a JPEG second frame-size declaration before any native decoding", async () => {
    const source = jpeg(2, 1), secondFrame = jpeg(5000, 5000).slice(2, 15);
    const forged = joined(source.slice(0, 15), secondFrame, source.slice(15));
    await expect(prepareBackgroundImage(file(forged, 2, 1, "image/jpeg"))).rejects.toThrow("PNG、JPEG 或 WebP");
    expect(decode).not.toHaveBeenCalled();
  });
  it("rejects animated PNG before decoding instead of silently importing an animation", async () => {
    const source = png(2, 1), animated = joined(source.slice(0, 33), chunk("acTL", new Uint8Array(8)), source.slice(33));
    await expect(prepareBackgroundImage(file(animated, 2, 1))).rejects.toThrow("暂不支持动画背景");
    expect(decode).not.toHaveBeenCalled();
  });
  it("uses actual native decode failure and closes a decoded image whose dimensions contradict its header", async () => {
    decode.mockRejectedValueOnce(new Error("broken pixel stream"));
    await expect(prepareBackgroundImage(file(png(2, 1), 2, 1))).rejects.toThrow("完整解码");
    await expect(prepareBackgroundImage(file(png(2, 1), 3, 1))).rejects.toThrow("PNG、JPEG 或 WebP");
    expect(bitmapClose).toHaveBeenCalledTimes(1);
  });
  it("handles a synchronous codec exception without leaving a timer or attempting network fallback", async () => {
    decode.mockImplementationOnce(() => { throw new Error("codec not ready"); });
    await expect(prepareBackgroundImage(file(png(2, 1), 2, 1))).rejects.toThrow("完整解码");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("explains missing browser decoding support without using img or remote URLs", async () => {
    vi.stubGlobal("createImageBitmap", undefined);
    await expect(prepareBackgroundImage(file(png(2, 1), 2, 1))).rejects.toThrow("更新浏览器");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("fully decodes, resizes to 1920, normalizes the name, and returns a bounded Blob rather than base64", async () => {
    const result = await prepareBackgroundImage(file(png(4000, 4000), 4000, 4000, "image/png", "C:\\照片\\星空\u0000.png"));
    expect(result.width).toBe(1920); expect(result.height).toBe(1920); expect(result.name).toBe("星空.png");
    expect(result.blob).toBeInstanceOf(Blob); expect(result.blob.type).toBe("image/webp"); expect(result.blob.size).toBeLessThanOrEqual(3 * 1024 * 1024);
    expect(bitmapClose).toHaveBeenCalledOnce(); expect(fetch).not.toHaveBeenCalled();
  });
  it("re-encodes JPEG with original location metadata removed and accepts EXIF orientation swaps", async () => {
    const result = await prepareBackgroundImage(file(jpeg(3, 2, "Exif GPS=PRIVATE-LOCATION"), 2, 3, "image/jpeg"));
    expect(result.width).toBe(2); expect(result.height).toBe(3);
    expect(await result.blob.text()).not.toContain("PRIVATE-LOCATION");
  });
  it("falls back to bounded JPEG if the browser has no WebP encoder", async () => {
    outputType = "image/jpeg";
    const result = await prepareBackgroundImage(file(png(2, 1), 2, 1));
    expect(result.blob.type).toBe("image/jpeg"); expect(encodedBlobs.length).toBe(2);
  });
  it("removes real browser-style WebP ICC/EXIF/XMP chunks, fixes RIFF length, and preserves alpha/image bytes", async () => {
    const encoded = webpWithMetadata(2, 1);
    vi.stubGlobal("document", { createElement: () => ({ width: 0, height: 0, getContext: () => ({ drawImage() {} }), toBlob: (cb: BlobCallback) => cb(new Blob([encoded], { type: "image/webp" })) }) });
    const result = await prepareBackgroundImage(file(png(2, 1), 2, 1));
    const bytes = new Uint8Array(await result.blob.arrayBuffer());
    expect(result.blob.type).toBe("image/webp"); expect(result.width).toBe(2); expect(result.height).toBe(1);
    expect(bytes[20]).toBe(0x10); expect(new DataView(bytes.buffer).getUint32(4, true)).toBe(bytes.length - 8);
    expect(bytes.slice(-14)).toEqual(encoded.slice(-14));
    const text = await result.blob.text();
    for (const metadata of ["ICCP", "EXIF", "XMP ", "PRIVATE-GPS", "PRIVATE-AUTHOR"]) expect(text).not.toContain(metadata);
  });
  it("strips private APP metadata from a JPEG encoder output while preserving its actual image stream", async () => {
    const encoded = jpeg(2, 1, "Exif PRIVATE-GPS");
    vi.stubGlobal("document", { createElement: () => ({ width: 0, height: 0, getContext: () => ({ drawImage() {} }), toBlob: (cb: BlobCallback, type: string) => cb(new Blob([type === "image/jpeg" ? encoded : png(2, 1)], { type: type === "image/jpeg" ? "image/jpeg" : "image/png" })) }) });
    const result = await prepareBackgroundImage(file(png(2, 1), 2, 1));
    expect(result.blob.type).toBe("image/jpeg"); expect(new Uint8Array(await result.blob.arrayBuffer())).toEqual(jpeg(2, 1));
    expect(await result.blob.text()).not.toContain("PRIVATE-GPS");
  });
  it("does not accept an oversized native encoded blob as a saved background", async () => {
    vi.stubGlobal("document", { createElement: () => ({ width: 0, height: 0, getContext: () => ({ drawImage() {} }), toBlob: (cb: BlobCallback, type: string) => cb(new Blob([new Uint8Array(3 * 1024 * 1024 + 1)], { type })) }) });
    await expect(prepareBackgroundImage(file(png(2, 1), 2, 1))).rejects.toThrow("压缩后仍然过大");
    expect(bitmapClose).toHaveBeenCalledOnce();
  });
});

describe("account-scoped local persistence", () => {
  it("an already-invalid save never decodes or opens a write transaction", async () => {
    const db = indexedDB as unknown as { open: ReturnType<typeof vi.fn> };
    const previous = normalizedImage(2, 1, "旧图.webp");
    records.set("user-a", { ...previous, userId: "user-a", version: 1 });
    await expect(saveBackgroundImage("user-a", normalizedImage(1, 2, "晚到.webp"), () => false)).resolves.toBe(false);
    expect(decode).not.toHaveBeenCalled(); expect(db.open).not.toHaveBeenCalled();
    expect((records.get("user-a") as any).blob).toBe(previous.blob);
  });
  it("invalidating the final stored-image decode retains the old record and closes the late bitmap", async () => {
    const previous = normalizedImage(2, 1, "旧图.webp"), next = normalizedImage(1, 2, "晚到.webp");
    await saveBackgroundImage("user-a", previous);
    const db = indexedDB as unknown as { open: ReturnType<typeof vi.fn> }, opens = db.open.mock.calls.length;
    let current = true, release: (() => void) | undefined;
    const closeLate = vi.fn();
    decode.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ width: 1, height: 2, close: closeLate }); }));
    const saving = saveBackgroundImage("user-a", next, () => current);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    current = false; release!();
    await expect(saving).resolves.toBe(false);
    expect(db.open.mock.calls).toHaveLength(opens); expect(closeLate).toHaveBeenCalledOnce();
    expect(await loadBackgroundImage("user-a")).toEqual(previous);
  });
  it("invalidating an opened database before the save continuation creates no transaction and closes it", async () => {
    const previous = normalizedImage(2, 1, "旧图.webp"), next = normalizedImage(1, 2, "晚到.webp");
    await saveBackgroundImage("user-a", previous);
    const db = indexedDB as unknown as { open: ReturnType<typeof vi.fn> }, originalOpen = db.open.getMockImplementation()! as () => any;
    let current = true, transaction: ReturnType<typeof vi.fn> | undefined;
    db.open.mockImplementationOnce(() => {
      const request = originalOpen();
      transaction = vi.spyOn(request.result, "transaction");
      let success: (() => void) | undefined;
      Object.defineProperty(request, "onsuccess", { set: callback => { success = () => { current = false; callback(); }; }, get: () => success });
      return request;
    });
    const closes = databaseClose.mock.calls.length;
    await expect(saveBackgroundImage("user-a", next, () => current)).resolves.toBe(false);
    expect(transaction).not.toHaveBeenCalled(); expect(databaseClose.mock.calls).toHaveLength(closes + 1);
    expect(await loadBackgroundImage("user-a")).toEqual(previous);
  });
  it("cancellation rolls back an already-started write before transaction completion", async () => {
    const previous = normalizedImage(2, 1, "旧图.webp"), next = normalizedImage(1, 2, "晚到.webp");
    await saveBackgroundImage("user-a", previous);
    const controller = new AbortController();
    afterMutationSuccess = () => controller.abort();
    await expect(saveBackgroundImage("user-a", next, () => true, controller.signal)).rejects.toThrow("保存已取消");
    afterMutationSuccess = undefined;
    expect(await loadBackgroundImage("user-a")).toEqual(previous);
  });
  it("an already-invalid clear never opens a database or changes the image", async () => {
    const db = indexedDB as unknown as { open: ReturnType<typeof vi.fn> };
    const previous = normalizedImage(2, 1, "旧图.webp");
    records.set("user-a", { ...previous, userId: "user-a", version: 1 });
    await expect(clearBackgroundImage("user-a", () => false)).resolves.toBe(false);
    expect(db.open).not.toHaveBeenCalled();
    expect(records.get("user-a")).toMatchObject({ blob: previous.blob, name: previous.name });
  });
  it("invalidating an opened database before the clear continuation creates no delete transaction", async () => {
    const previous = normalizedImage(2, 1, "旧图.webp");
    await saveBackgroundImage("user-a", previous);
    const db = indexedDB as unknown as { open: ReturnType<typeof vi.fn> }, originalOpen = db.open.getMockImplementation()! as () => any;
    let current = true, transaction: ReturnType<typeof vi.fn> | undefined;
    db.open.mockImplementationOnce(() => {
      const request = originalOpen();
      transaction = vi.spyOn(request.result, "transaction");
      let success: (() => void) | undefined;
      Object.defineProperty(request, "onsuccess", { set: callback => { success = () => { current = false; callback(); }; }, get: () => success });
      return request;
    });
    const closes = databaseClose.mock.calls.length;
    await expect(clearBackgroundImage("user-a", () => current)).resolves.toBe(false);
    expect(transaction).not.toHaveBeenCalled(); expect(databaseClose.mock.calls).toHaveLength(closes + 1);
    expect(await loadBackgroundImage("user-a")).toEqual(previous);
  });
  it("cancellation rolls back an already-started delete before transaction completion", async () => {
    const previous = normalizedImage(2, 1, "旧图.webp");
    await saveBackgroundImage("user-a", previous);
    const controller = new AbortController();
    afterMutationSuccess = () => controller.abort();
    await expect(clearBackgroundImage("user-a", () => true, controller.signal)).rejects.toThrow("清除已取消");
    afterMutationSuccess = undefined;
    expect(await loadBackgroundImage("user-a")).toEqual(previous);
  });
  it("stores only one Blob per account and keeps two accounts independent", async () => {
    expect(await loadBackgroundImage("user-a")).toBeUndefined();
    const first = normalizedImage(2, 1, "甲.webp"), second = normalizedImage(1, 2, "乙.webp");
    await saveBackgroundImage("user-a", first); await saveBackgroundImage("user-b", second);
    expect(await loadBackgroundImage("user-a")).toEqual(first); expect(await loadBackgroundImage("user-b")).toEqual(second);
    await clearBackgroundImage("user-a"); expect(await loadBackgroundImage("user-a")).toBeUndefined();
    expect(await loadBackgroundImage("user-b")).toEqual(second); expect(databaseClose).toHaveBeenCalledTimes(8);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("waits for transaction commit; a quota/abort after request success preserves the previous background", async () => {
    const previous = normalizedImage(2, 1, "旧图.webp"), next = normalizedImage(1, 2, "新图.webp");
    await saveBackgroundImage("user-a", previous); abortNextWrite = true;
    await expect(saveBackgroundImage("user-a", next)).rejects.toThrow("原背景未改变");
    expect(await loadBackgroundImage("user-a")).toEqual(previous);
    expect(databaseClose).toHaveBeenCalledTimes(3);
  });
  it("an aborted delete also retains the image", async () => {
    const previous = normalizedImage(); await saveBackgroundImage("user-a", previous); abortNextWrite = true;
    await expect(clearBackgroundImage("user-a")).rejects.toThrow("原背景未改变");
    expect(await loadBackgroundImage("user-a")).toEqual(previous);
  });
  it("explains unavailable local storage and does not implicitly erase records", async () => {
    const previous = normalizedImage(); await saveBackgroundImage("user-a", previous);
    vi.stubGlobal("indexedDB", undefined);
    await expect(loadBackgroundImage("user-a")).rejects.toThrow("本地存储不可用");
    expect(records.get("user-a")).toMatchObject({ blob: previous.blob });
  });
  it("rejects corrupt persisted metadata, cross-account records and arbitrary CSS/URL fields without removing them", async () => {
    for (const change of [{ width: 99 }, { userId: "user-b" }, { version: 2 }, { name: "../hidden.webp" }, { url: "https://example.com/secret" }, { css: "background:url(javascript:alert(1))" }]) {
      const record = { ...normalizedImage(), userId: "user-a", version: 1, ...change };
      records.set("user-a", record);
      await expect(loadBackgroundImage("user-a")).rejects.toThrow("已损坏");
      expect(records.get("user-a")).toBe(record);
    }
    expect(fetch).not.toHaveBeenCalled();
  });
  it("refuses forged or invalid saved bytes before overwriting a valid record", async () => {
    const previous = normalizedImage(); await saveBackgroundImage("user-a", previous);
    await expect(saveBackgroundImage("user-a", { ...previous, blob: new Blob(["<svg>script</svg>"], { type: "image/webp" }) })).rejects.toThrow();
    await expect(saveBackgroundImage("user-a", { ...previous, name: "bad\u0000.webp" })).rejects.toThrow("已损坏");
    await expect(saveBackgroundImage("user-a", { ...previous, url: "https://example.com" } as any)).rejects.toThrow("已损坏");
    expect(await loadBackgroundImage("user-a")).toEqual(previous);
  });
  it("does not persist an externally constructed JPEG retaining private EXIF metadata", async () => {
    const previous = normalizedImage(); await saveBackgroundImage("user-a", previous);
    const blob = new Blob([jpeg(2, 1, "Exif GPS=PRIVATE-LOCATION")], { type: "image/jpeg" });
    decodedSizes.set(blob, { width: 2, height: 1 });
    await expect(saveBackgroundImage("user-a", { ...previous, blob })).rejects.toThrow("已损坏");
    expect(await loadBackgroundImage("user-a")).toEqual(previous);
  });
  it("rejects bad and oversized account IDs before touching browser storage", async () => {
    const db = indexedDB as unknown as { open: ReturnType<typeof vi.fn> };
    for (const userId of ["", " a", "a ", "a\u0000", "x".repeat(201)]) {
      await expect(loadBackgroundImage(userId)).rejects.toThrow("账号标识无效");
      await expect(saveBackgroundImage(userId, normalizedImage())).rejects.toThrow("账号标识无效");
      await expect(clearBackgroundImage(userId)).rejects.toThrow("账号标识无效");
    }
    expect(db.open).not.toHaveBeenCalled();
  });
});
