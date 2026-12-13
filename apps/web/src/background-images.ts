/** Personal background images stay in this browser; no API or remote URL is used. */
export type BackgroundImage = { blob: Blob; name: string; width: number; height: number };

const MAX_INPUT_BYTES = 10 * 1024 * 1024;
const MAX_PIXELS = 20_000_000;
const MAX_EDGE = 1920;
const MAX_SAVED_BYTES = 3 * 1024 * 1024;
const DB_NAME = "tongzhou-background-images";
const STORE_NAME = "images";
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
type ImageHeader = { type: string; width: number; height: number; containsMetadata?: boolean; metadataRanges?: [number, number][]; webpFlagsOffset?: number };
type ImageRecord = BackgroundImage & { userId: string; version: 1 };
type DecodedImage = { source: CanvasImageSource; width: number; height: number; close: () => void };

function validUserId(userId: string) {
  if (typeof userId !== "string" || !userId || userId.length > 200 || userId.trim() !== userId || /[\u0000-\u001f\u007f]/.test(userId)) {
    throw new Error("无法读取背景设置：账号标识无效，请重新登录。");
  }
}

function dimensions(width: number, height: number): { width: number; height: number } {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || width * height > MAX_PIXELS) {
    throw new Error("图片尺寸过大或无效，请选择不超过 2000 万像素的图片。");
  }
  return { width, height };
}

function badImage(): never { throw new Error("无法读取这张图片，请选择完整的 PNG、JPEG 或 WebP 图片。"); }
function ascii(bytes: Uint8Array, offset: number, length: number) {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

/** Check allocation-driving dimensions before asking the browser's codec to decode. */
function imageHeader(bytes: Uint8Array): ImageHeader {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 8 && bytes[0] === 137 && ascii(bytes, 1, 3) === "PNG" && bytes[4] === 13 && bytes[5] === 10 && bytes[6] === 26 && bytes[7] === 10) {
    if (bytes.length < 33 || view.getUint32(8) !== 13 || ascii(bytes, 12, 4) !== "IHDR") badImage();
    const size = dimensions(view.getUint32(16), view.getUint32(20));
    let offset = 8, sawData = false, sawEnd = false;
    while (offset + 12 <= bytes.length) {
      const length = view.getUint32(offset), name = ascii(bytes, offset + 4, 4);
      const end = offset + 12 + length;
      if (end > bytes.length || (offset > 8 && name === "IHDR")) badImage();
      if (name === "acTL") throw new Error("请使用静态 PNG 或 WebP 图片，暂不支持动画背景。");
      if (name === "IDAT") sawData = true;
      if (name === "IEND") {
        if (length !== 0 || end !== bytes.length) badImage();
        sawEnd = true;
        break;
      }
      offset = end;
    }
    if (!sawData || !sawEnd) badImage();
    return { type: "image/png", ...size };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    if (bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) badImage();
    const startOfFrame = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
    let offset = 2, size: { width: number; height: number } | undefined, inScan = false, containsMetadata = false;
    const metadataRanges: [number, number][] = [];
    while (offset < bytes.length) {
      if (inScan) { while (offset < bytes.length && bytes[offset] !== 0xff) offset++; }
      if (offset >= bytes.length) badImage();
      const markerStart = offset;
      if (bytes[offset++] !== 0xff) badImage();
      while (offset < bytes.length && bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++];
      if (marker === undefined || marker === 0xd8) badImage();
      if (marker === 0x00) { if (!inScan) badImage(); continue; }
      if (marker === 0xd9) {
        if (!size || !inScan || offset !== bytes.length) badImage();
        return { type: "image/jpeg", ...size, containsMetadata, metadataRanges };
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { if (!inScan) badImage(); continue; }
      if (offset + 2 > bytes.length) badImage();
      const length = view.getUint16(offset);
      if (length < 2 || offset + length > bytes.length) badImage();
      if (startOfFrame.has(marker)) {
        if (size || inScan || length < 8 || bytes[offset + 7] < 1 || bytes[offset + 7] > 4 || length !== 8 + 3 * bytes[offset + 7]) badImage();
        size = dimensions(view.getUint16(offset + 5), view.getUint16(offset + 3));
      }
      if (marker === 0xda) { if (!size || length < 6) badImage(); inScan = true; }
      if ((marker >= 0xe1 && marker <= 0xef) || marker === 0xfe) { containsMetadata = true; metadataRanges.push([markerStart, offset + length]); }
      offset += length;
    }
    badImage();
  }
  if (bytes.length >= 20 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") {
    if (view.getUint32(4, true) + 8 !== bytes.length) badImage();
    let offset = 12, size: { width: number; height: number } | undefined, sawImage = false, containsMetadata = false;
    let webpFlagsOffset: number | undefined;
    const metadataRanges: [number, number][] = [];
    while (offset + 8 <= bytes.length) {
      const name = ascii(bytes, offset, 4), length = view.getUint32(offset + 4, true), body = offset + 8;
      const end = body + length + (length % 2);
      if (end > bytes.length) badImage();
      if (name === "EXIF" || name === "XMP " || name === "ICCP") { containsMetadata = true; metadataRanges.push([offset, end]); }
      if (name === "VP8X") {
        if (length !== 10 || size) badImage();
        webpFlagsOffset = body;
        if (bytes[body] & 2) throw new Error("请使用静态 PNG 或 WebP 图片，暂不支持动画背景。");
        size = dimensions(1 + bytes[body + 4] + (bytes[body + 5] << 8) + (bytes[body + 6] << 16), 1 + bytes[body + 7] + (bytes[body + 8] << 8) + (bytes[body + 9] << 16));
      } else if (name === "VP8 " || name === "VP8L") {
        if (sawImage) badImage();
        let frame: { width: number; height: number };
        if (name === "VP8 ") {
          if (length < 10 || bytes[body] & 1 || bytes[body + 3] !== 0x9d || bytes[body + 4] !== 1 || bytes[body + 5] !== 0x2a) badImage();
          frame = dimensions(view.getUint16(body + 6, true) & 0x3fff, view.getUint16(body + 8, true) & 0x3fff);
        } else {
          if (length < 5 || bytes[body] !== 0x2f) badImage();
          const bits = view.getUint32(body + 1, true);
          if (bits >>> 29) badImage();
          frame = dimensions((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
        }
        if (size && (frame.width !== size.width || frame.height !== size.height)) badImage();
        size = frame;
        sawImage = true;
      }
      offset = end;
    }
    if (offset !== bytes.length || !size || !sawImage) badImage();
    return { type: "image/webp", ...size, containsMetadata, metadataRanges, webpFlagsOffset };
  }
  badImage();
}

async function readHeader(blob: Blob, maximum: number): Promise<ImageHeader> {
  if (!(blob instanceof Blob) || blob.size === 0 || blob.size > maximum) {
    throw new Error(maximum === MAX_INPUT_BYTES ? "图片不能超过 10 MiB，请选择更小的图片。" : "保存的背景图片过大或已损坏，请重新导入。");
  }
  const header = imageHeader(new Uint8Array(await blob.arrayBuffer()));
  if (blob.type && blob.type.toLowerCase() !== header.type) badImage();
  return header;
}

/** Canvas encoders may generate their own ICC profile. Strip metadata from the
 * encoded stream, preserving image chunks, alpha, JPEG tables and scan bytes. */
async function cleanEncoderOutput(blob: Blob): Promise<Blob> {
  const bytes = new Uint8Array(await blob.arrayBuffer()), header = imageHeader(bytes);
  if (!header.containsMetadata) return blob;
  const ranges = header.metadataRanges;
  if (!ranges?.length || !["image/webp", "image/jpeg"].includes(header.type)) badImage();
  if (header.type === "image/webp" && header.webpFlagsOffset !== undefined) {
    bytes[header.webpFlagsOffset] &= ~0x2c; // ICCP, EXIF, XMP; preserve alpha/animation flags.
  }
  const removed = ranges.reduce((sum, [start, end]) => sum + end - start, 0);
  const clean = new Uint8Array(bytes.length - removed);
  let read = 0, write = 0;
  for (const [start, end] of ranges) {
    clean.set(bytes.subarray(read, start), write); write += start - read; read = end;
  }
  clean.set(bytes.subarray(read), write);
  if (header.type === "image/webp") new DataView(clean.buffer).setUint32(4, clean.length - 8, true);
  const checked = imageHeader(clean);
  if (checked.containsMetadata || checked.width !== header.width || checked.height !== header.height) badImage();
  return new Blob([clean], { type: header.type });
}

function decodeImage(blob: Blob): Promise<DecodedImage> {
  if (typeof createImageBitmap === "function") {
    return new Promise((resolve, reject) => {
      let finished = false;
      const timer = setTimeout(() => { finished = true; reject(new Error("图片解码超时，请选择较小的图片后重试。")); }, 15_000);
      let task: Promise<ImageBitmap>;
      try { task = createImageBitmap(blob); }
      catch { finished = true; clearTimeout(timer); reject(new Error("图片无法完整解码，请重新选择图片。")); return; }
      task.then(bitmap => {
        if (finished) { bitmap.close(); return; }
        finished = true; clearTimeout(timer);
        resolve({ source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() });
      }, () => {
        if (finished) return;
        finished = true; clearTimeout(timer); reject(new Error("图片无法完整解码，请重新选择图片。"));
      });
    });
  }
  // Do not fall back to blob: URLs or <img>, which the platform CSP disallows.
  return Promise.reject(new Error("当前浏览器不支持图片背景，请更新浏览器后重试。"));
}

function checkedDecodeSize(decoded: DecodedImage, header: ImageHeader) {
  dimensions(decoded.width, decoded.height);
  const matches = decoded.width === header.width && decoded.height === header.height;
  const rotatedJpeg = header.type === "image/jpeg" && decoded.width === header.height && decoded.height === header.width;
  if (!matches && !rotatedJpeg) badImage();
}

function safeName(name: string): string {
  const leaf = String(name).split(/[\\/]/).pop() ?? "";
  return [...leaf.replace(/[\u0000-\u001f\u007f]/g, "").trim()].slice(0, 120).join("") || "我的背景";
}

function encodeCanvas(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("图片压缩超时，请稍后重试。")), 15_000);
    try { canvas.toBlob(blob => { clearTimeout(timer); resolve(blob); }, type, quality); }
    catch { clearTimeout(timer); reject(new Error("浏览器无法处理这张图片，请重新选择。")); }
  });
}

export async function prepareBackgroundImage(file: File): Promise<BackgroundImage> {
  if (!(file instanceof Blob) || typeof file.name !== "string" || (file.type && !IMAGE_TYPES.has(file.type.toLowerCase()))) badImage();
  const header = await readHeader(file, MAX_INPUT_BYTES), decoded = await decodeImage(file);
  try {
    checkedDecodeSize(decoded, header);
    if (typeof document === "undefined") throw new Error("当前浏览器不支持图片背景，请更新浏览器后重试。");
    const canvas = document.createElement("canvas"), context = canvas.getContext("2d");
    if (!context) throw new Error("浏览器无法处理这张图片，请重新选择。");
    const ratio = Math.min(1, MAX_EDGE / Math.max(decoded.width, decoded.height));
    let width = Math.max(1, Math.round(decoded.width * ratio)), height = Math.max(1, Math.round(decoded.height * ratio));
    for (let scale = 0; scale < 3; scale++) {
      canvas.width = width; canvas.height = height;
      context.drawImage(decoded.source, 0, 0, width, height);
      for (const type of ["image/webp", "image/jpeg"]) {
        for (const quality of [0.86, 0.68, 0.46]) {
          const encodedBlob = await encodeCanvas(canvas, type, quality);
          if (encodedBlob && encodedBlob.type === type && encodedBlob.size > 0 && encodedBlob.size <= MAX_SAVED_BYTES) {
            const blob = await cleanEncoderOutput(encodedBlob);
            // Verify the browser encoder output too; no original metadata is retained.
            const encoded = await readHeader(blob, MAX_SAVED_BYTES);
            if (encoded.width !== width || encoded.height !== height || encoded.containsMetadata) badImage();
            return { blob, name: safeName(file.name), width, height };
          }
          // Unsupported WebP encoders commonly return PNG. Go straight to JPEG.
          if (encodedBlob && encodedBlob.type !== type) break;
        }
      }
      width = Math.max(1, Math.round(width * 0.75)); height = Math.max(1, Math.round(height * 0.75));
    }
    throw new Error("图片压缩后仍然过大，请选择较小的图片。");
  } finally { decoded.close(); }
}

export async function validateSavedBackgroundImage(image: BackgroundImage): Promise<BackgroundImage> { return storedImage(image); }
export async function backgroundThumbnail(image: BackgroundImage): Promise<BackgroundImage> {
  const decoded=await decodeImage(image.blob);
  try {
    const canvas=document.createElement('canvas'),context=canvas.getContext('2d');
    if(!context)throw Error('浏览器无法生成背景缩略图，原来的背景已保留。');
    const ratio=Math.min(1,240/Math.max(decoded.width,decoded.height));
    canvas.width=Math.max(1,Math.round(decoded.width*ratio));canvas.height=Math.max(1,Math.round(decoded.height*ratio));
    context.drawImage(decoded.source,0,0,canvas.width,canvas.height);
    const encoded=await encodeCanvas(canvas,'image/jpeg',.75);
    if(!encoded||encoded.size>160*1024)throw Error('无法保存这张图片的缩略图，请选择较小的图片。');
    const blob=await cleanEncoderOutput(encoded);
    return {blob,name:image.name,width:canvas.width,height:canvas.height};
  }finally{decoded.close();}
}

function openDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") return Promise.reject(new Error("浏览器本地存储不可用，无法保存图片背景。"));
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = () => { if (!settled) { settled = true; clearTimeout(timer); reject(new Error("浏览器本地存储不可用或被其他页面占用，请稍后重试。")); } };
    const timer = setTimeout(fail, 5_000);
    let request: IDBOpenDBRequest;
    try { request = indexedDB.open(DB_NAME, 1); } catch { fail(); return; }
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) request.result.createObjectStore(STORE_NAME, { keyPath: "userId" });
    };
    request.onerror = fail; request.onblocked = fail;
    request.onsuccess = () => {
      if (settled) { request.result.close(); return; }
      settled = true; clearTimeout(timer);
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
  });
}

async function storedImage(image: unknown, fromRecord = false): Promise<BackgroundImage> {
  if (!image || typeof image !== "object") throw new Error("保存的背景图片已损坏，请清除后重新导入。");
  const value = image as BackgroundImage;
  const allowed = fromRecord ? ["blob", "name", "width", "height", "userId", "version"] : ["blob", "name", "width", "height"];
  if (Object.keys(value).some(key => !allowed.includes(key)) || !(value.blob instanceof Blob) || !["image/webp", "image/jpeg"].includes(value.blob.type) || typeof value.name !== "string" || !value.name || value.name !== safeName(value.name) || !Number.isInteger(value.width) || !Number.isInteger(value.height) || value.width < 1 || value.height < 1 || value.width > MAX_EDGE || value.height > MAX_EDGE) {
    throw new Error("保存的背景图片已损坏，请清除后重新导入。");
  }
  const header = await readHeader(value.blob, MAX_SAVED_BYTES);
  if (header.width !== value.width || header.height !== value.height || header.containsMetadata) throw new Error("保存的背景图片已损坏，请清除后重新导入。");
  const decoded = await decodeImage(value.blob);
  try { checkedDecodeSize(decoded, header); } finally { decoded.close(); }
  return { blob: value.blob, name: value.name, width: value.width, height: value.height };
}

async function transactionValue(database: IDBDatabase, userId: string, operation: "get" | "put" | "delete", record?: ImageRecord, signal?: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let value: unknown, transaction: IDBTransaction, settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", cancel);
      error ? reject(error) : resolve(value);
    };
    const failure = () => finish(new Error(operation === "get"
      ? "无法读取背景图片：浏览器本地存储不可用，请稍后重试。"
      : operation === "delete" ? "背景图片未清除：浏览器本地存储不可用。原背景未改变。"
        : "背景图片未保存：浏览器本地存储不可用或空间不足。原背景未改变。"));
    const cancel = () => {
      // Abort rolls back an active transaction. A transaction committed before
      // cancellation cannot be undone here; later writes/deletes follow IDB order.
      try { transaction.abort(); }
      catch { return; }
      finish(new Error(operation === "delete" ? "背景图片清除已取消，原背景未改变。" : "背景图片保存已取消，原背景未改变。"));
    };
    try {
      transaction = database.transaction(STORE_NAME, operation === "get" ? "readonly" : "readwrite");
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) { cancel(); return; }
      const store = transaction.objectStore(STORE_NAME);
      const request = operation === "get" ? store.get(userId) : operation === "put" ? store.put(record!) : store.delete(userId);
      request.onsuccess = () => { value = request.result; };
      request.onerror = failure;
      transaction.oncomplete = () => finish();
      transaction.onerror = failure; transaction.onabort = failure;
    } catch { failure(); }
  });
}

export async function loadBackgroundImage(userId: string): Promise<BackgroundImage | undefined> {
  validUserId(userId);
  const database = await openDatabase();
  let record: unknown;
  try { record = await transactionValue(database, userId, "get"); } finally { database.close(); }
  if (record === undefined) return undefined;
  if (!record || typeof record !== "object" || (record as ImageRecord).version !== 1 || (record as ImageRecord).userId !== userId) {
    throw new Error("保存的背景图片已损坏，请清除后重新导入。");
  }
  return storedImage(record, true);
}

export async function saveBackgroundImage(userId: string, image: BackgroundImage, isCurrent: () => boolean = () => true, signal?: AbortSignal): Promise<boolean> {
  validUserId(userId);
  const current = () => !signal?.aborted && isCurrent();
  if (!current()) return false;
  const checked = await storedImage(image);
  if (!current()) return false;
  const database = await openDatabase();
  try {
    // No asynchronous boundary separates this last check from transaction creation.
    if (!current()) return false;
    await transactionValue(database, userId, "put", { ...checked, userId, version: 1 }, signal);
    return true;
  } finally { database.close(); }
}

export async function clearBackgroundImage(userId: string, isCurrent: () => boolean = () => true, signal?: AbortSignal): Promise<boolean> {
  validUserId(userId);
  const current = () => !signal?.aborted && isCurrent();
  if (!current()) return false;
  const database = await openDatabase();
  try {
    // A late database open must not delete after account/scope cancellation.
    if (!current()) return false;
    await transactionValue(database, userId, "delete", undefined, signal);
    return true;
  } finally { database.close(); }
}
