import { chromium, type BrowserContext, type Page } from "playwright-core";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
export const BROWSER_POLICY = "mac-static-browser-v1";
export const PREVIEW_ORIGIN = "https://relay-preview.invalid";
export const browserAction = z
  .object({
    action: z.enum([
      "snapshot",
      "screenshot",
      "click",
      "fill",
      "select",
      "scroll",
      "viewport",
      "assert_text",
      "assert_visible",
      "assert_value",
      "assert_count",
    ]),
    ref: z.string().max(40).optional(),
    value: z.string().max(4000).optional(),
    direction: z.enum(["up", "down"]).optional(),
    size: z.enum(["desktop", "tablet", "mobile"]).optional(),
    text: z.string().max(2000).optional(),
    present: z.boolean().optional(),
    count: z.number().int().min(0).max(10000).optional(),
    target: z
      .enum(["buttons", "links", "inputs", "selects", "textareas"])
      .optional(),
  })
  .strict();
export const BROWSER_TOOL_SCHEMA = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: [
        "snapshot",
        "screenshot",
        "click",
        "fill",
        "select",
        "scroll",
        "viewport",
        "assert_text",
        "assert_visible",
        "assert_value",
        "assert_count",
      ],
    },
    ref: { type: "string" },
    value: { type: "string" },
    direction: { type: "string", enum: ["up", "down"] },
    size: { type: "string", enum: ["desktop", "tablet", "mobile"] },
    text: { type: "string" },
    present: { type: "boolean" },
    count: { type: "integer", minimum: 0, maximum: 10000 },
    target: {
      type: "string",
      enum: ["buttons", "links", "inputs", "selects", "textareas"],
    },
  },
  required: ["action"],
  additionalProperties: false,
};
const mime = (path: string) =>
  /\.html?$/i.test(path)
    ? "text/html; charset=utf-8"
    : /\.css$/i.test(path)
      ? "text/css"
      : /\.json$/i.test(path)
        ? "application/json"
        : /\.(m?js)$/i.test(path)
          ? "text/javascript"
          : /\.png$/i.test(path)
            ? "image/png"
            : /\.jpe?g$/i.test(path)
              ? "image/jpeg"
              : /\.gif$/i.test(path)
                ? "image/gif"
                : /\.webp$/i.test(path)
                  ? "image/webp"
                  : /\.woff2?$/i.test(path)
                    ? "font/woff2"
                    : "application/octet-stream";
export type BrowserResource = { path: string; bytes: Buffer; hash: string };
/** New browser process, kernel network deny, virtual manifest-only origin, no private profile. */
export class BrowserSession {
  private context?: BrowserContext;
  private page?: Page;
  private dir?: string;
  private closed = false;
  private refs = new Map<string, ReturnType<Page["locator"]>>();
  private generation = 0;
  private count = 0;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    private resources: BrowserResource[],
    private check: () => void,
    private record: (action: string, result: string, passed?: boolean) => void,
    private blocked: (reason: string) => void,
    private pageError: (reason: string) => void,
    private maxActions = 60,
    private options: {
      backend?: "container";
      routeMode?: "files" | "spa";
    } = {},
  ) {}
  async open(entry: string) {
    const linux = this.options.backend === "container";
    if (linux && (process.platform !== "linux" || process.getuid?.() === 0))
      throw Error("隔离执行器必须在 Linux 中以非 root 身份启动");
    if (!linux && process.platform !== "darwin")
      throw Error("交互浏览器仅在已验证的 Mac 运行；其他系统保持关闭");
    if (
      !this.resources.some((f) => f.path === entry && /\.html?$/i.test(f.path))
    )
      throw Error("页面入口不在固定版本资源清单");
    this.check();
    // Chromium's singleton Unix socket has a strict macOS path-length limit.
    this.dir = await realpath(
      await mkdtemp(join(linux ? tmpdir() : "/private/tmp", "relay-browser-")),
    );
    const literal = JSON.stringify(this.dir);
    const policy = `(version 1)(allow default)(deny network*)(allow network* (local unix-socket (subpath ${literal})))(deny file-read* (subpath "/Users"))(deny file-write*)(allow file-read* (subpath ${literal}))(allow file-write* (subpath ${literal}) (literal "/dev/null"))`;
    try {
      this.context = await chromium.launchPersistentContext(
        join(this.dir, "profile"),
        {
          executablePath: linux
            ? undefined
            : resolve("scripts/browser-launcher.sh"),
          headless: true,
          channel: linux ? "chromium" : undefined,
          chromiumSandbox: true,
          env: linux
            ? {
                PATH: "/usr/bin:/bin",
                HOME: this.dir,
                TMPDIR: this.dir,
                PLAYWRIGHT_BROWSERS_PATH: "/ms-playwright",
              }
            : {
                PATH: "/usr/bin:/bin",
                TMPDIR: this.dir,
                MAC_CHROMIUM_TMPDIR: this.dir,
                RELAY_BROWSER_POLICY: policy,
              },
          args: [
            "--disable-background-networking",
            "--disable-extensions",
            "--disable-sync",
            "--disable-component-update",
            "--disable-breakpad",
            "--disable-crash-reporter",
            "--no-first-run",
            "--disable-quic",
            "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
            "--host-resolver-rules=MAP * ~NOTFOUND",
          ],
          acceptDownloads: false,
          serviceWorkers: "block",
          permissions: [],
          viewport: { width: 1100, height: 760 },
          timeout: 15000,
        },
      );
      const ctx = this.context;
      if (this.closed) {
        await ctx.close();
        throw Error("浏览器准备期间已停止");
      }
      ctx.setDefaultTimeout(4000);
      await ctx.route("**/*", async (route) => {
        try {
          this.check();
          if (this.closed) return await route.abort();
          const req = route.request(),
            u = new URL(req.url());
          const path = decodeURIComponent(u.pathname.slice(1));
          const resource =
            this.resources.find((f) => f.path === path) ??
            (this.options.routeMode === "spa" &&
            req.isNavigationRequest() &&
            !req.frame().parentFrame()
              ? this.resources.find((f) => f.path === entry)
              : undefined);
          if (
            u.origin !== PREVIEW_ORIGIN ||
            !["GET", "HEAD"].includes(req.method()) ||
            !resource ||
            (req.isNavigationRequest() && req.frame().parentFrame())
          ) {
            this.blocked(
              `已拦截 ${u.protocol}//${u.host}${u.pathname}`.slice(0, 500),
            );
            return await route.abort("blockedbyclient");
          }
          await route.fulfill({
            status: 200,
            contentType: mime(resource.path),
            body: resource.bytes,
            headers: {
              "Content-Security-Policy": `default-src 'none'; script-src ${PREVIEW_ORIGIN} 'unsafe-inline'; style-src ${PREVIEW_ORIGIN} 'unsafe-inline'; img-src ${PREVIEW_ORIGIN} data:; font-src ${PREVIEW_ORIGIN}; connect-src ${PREVIEW_ORIGIN}; worker-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; sandbox allow-scripts allow-same-origin`,
              "Permissions-Policy":
                "camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), usb=(), serial=(), payment=()",
              "X-Content-Type-Options": "nosniff",
              "Referrer-Policy": "no-referrer",
            },
          });
        } catch {
          await route.abort().catch(() => {});
        }
      });
      await ctx.routeWebSocket("**/*", (ws) => {
        this.blocked("WebSocket 已阻止");
        ws.close();
      });
      const pages = ctx.pages();
      this.page = pages[0] ?? (await ctx.newPage());
      ctx.on("page", (page) => {
        if (page !== this.page) {
          this.blocked("新窗口已阻止");
          void page.close();
        }
      });
      this.page.on("download", (download) => {
        this.blocked("下载已阻止");
        void download.cancel();
      });
      this.page.on("dialog", (dialog) => {
        this.blocked("页面弹窗已关闭");
        void dialog.dismiss();
      });
      this.page.on("pageerror", (e) =>
        this.pageError(e.message.slice(0, 2000)),
      );
      this.page.on("console", (m) => {
        if (m.type() === "error") this.pageError(m.text().slice(0, 2000));
      });
      await this.page.goto(`${PREVIEW_ORIGIN}/${entry}`, {
        waitUntil: "domcontentloaded",
      });
      if (this.closed) throw Error("浏览器已停止");
      this.check();
    } catch (e) {
      await this.close();
      throw e;
    }
  }
  action(raw: unknown): Promise<any> {
    const next = this.queue.then(() => this.perform(raw));
    this.queue = next.catch(() => {});
    return next;
  }
  private async perform(raw: unknown) {
    this.check();
    if (this.closed || !this.page) throw Error("浏览器已停止");
    if (++this.count > this.maxActions)
      throw Error("已达到浏览器动作上限；不会自动开启新调用");
    const d = browserAction.parse(raw),
      p = this.page;
    if (!p.url().startsWith(PREVIEW_ORIGIN + "/"))
      throw Error("页面已离开本次允许入口，工具已阻止");
    let result: any;
    try {
      if (d.action === "snapshot") {
        this.refs.clear();
        const gen = ++this.generation;
        const candidates = p.locator(
          "button,a,input,textarea,select,[role=button],[role=checkbox]",
        );
        const candidateCount = await candidates.count();
        const elements = [];
        for (let i = 0; i < Math.min(candidateCount, 120); i++) {
          const el = candidates.nth(i);
          if (!(await el.isVisible())) continue;
          const ref = `e${gen}-${i}`;
          this.refs.set(ref, el);
          elements.push({
            ref,
            tag: await el.evaluate((e) => e.tagName.toLowerCase()),
            name: (
              (await el.getAttribute("aria-label")) ??
              (await el.innerText()) ??
              ""
            ).slice(0, 200),
            type: await el.getAttribute("type"),
          });
        }
        const text = await p.locator("body").innerText();
        result = {
          url: p.url(),
          text: text.slice(0, 18000),
          elements,
          coverage: {
            textTruncated: text.length > 18000,
            elementLimitReached: candidateCount > 120,
            candidateCount,
          },
        };
      } else if (d.action === "screenshot") {
        const image = await p.screenshot({
          type: "png",
          fullPage: false,
          timeout: 4000,
        });
        this.check();
        this.record(d.action, `PNG ${image.length} bytes`);
        return { image };
      } else if (["click", "fill", "select"].includes(d.action)) {
        const el = d.ref ? this.refs.get(d.ref) : undefined;
        if (!el) throw Error("请先读取页面结构并使用最新元素编号");
        if ((await el.count()) !== 1 || !(await el.isVisible()))
          throw Error("元素已变化，请重新读取页面结构");
        if (d.action === "click") {
          if ((await el.getAttribute("download")) !== null) {
            this.blocked("下载已阻止：不允许点击下载链接");
            throw Error("不允许下载文件");
          }
          await el.click({ noWaitAfter: true });
        }
        if (d.action === "fill") {
          if (d.value === undefined) throw Error("缺少输入文字");
          await el.fill(d.value);
        }
        if (d.action === "select") {
          if (d.value === undefined) throw Error("缺少选项");
          await el.selectOption(d.value);
        }
        result = { performed: true };
        this.refs.clear();
      } else if (d.action === "viewport") {
        await p.setViewportSize(
          d.size === "mobile"
            ? { width: 390, height: 760 }
            : d.size === "tablet"
              ? { width: 768, height: 900 }
              : { width: 1100, height: 760 },
        );
        result = { size: p.viewportSize() };
        this.refs.clear();
      } else if (d.action === "scroll") {
        await p.mouse.wheel(0, d.direction === "up" ? -500 : 500);
        result = { performed: true };
      } else if (
        ["assert_visible", "assert_value", "assert_count"].includes(d.action)
      ) {
        const el = d.ref ? this.refs.get(d.ref) : undefined;
        if (d.action !== "assert_count" && !el)
          throw Error("请先读取页面结构并使用最新元素编号");
        if (d.action === "assert_visible") {
          const visible = await el!.isVisible();
          result = {
            kind: "实际可见性断言",
            visible,
            passed: visible === (d.present ?? true),
          };
        } else if (d.action === "assert_value") {
          if (d.value === undefined) throw Error("缺少预期输入值");
          const value = await el!.inputValue();
          result = { kind: "实际输入值断言", value, passed: value === d.value };
        } else {
          if (d.count === undefined || !d.target)
            throw Error("缺少预期数量或元素类别");
          const selectors = {
            buttons: "button,[role=button]",
            links: "a",
            inputs: "input",
            selects: "select",
            textareas: "textarea",
          };
          const count = await p.locator(selectors[d.target]).count();
          result = {
            kind: "实际元素数量断言",
            count,
            passed: count === d.count,
          };
        }
      } else {
        if (!d.text?.trim()) throw Error("缺少断言文字");
        const present = (await p.locator("body").innerText()).includes(d.text);
        result = {
          text: d.text,
          present,
          passed: present === (d.present ?? true),
          kind: "实际文本断言",
        };
      }
      this.check();
      this.record(
        d.action,
        JSON.stringify(result).slice(0, 24000),
        result.passed,
      );
      return result;
    } catch (e: any) {
      this.record(d.action, `失败：${e.message}`.slice(0, 2000), false);
      throw e;
    }
  }
  async close() {
    this.closed = true;
    this.refs.clear();
    await this.context?.close().catch(() => {});
    if (this.dir) await rm(this.dir, { recursive: true, force: true });
  }
}
