import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  SharedDraftEditor,
  SharedDraftPreview,
} from "../apps/web/src/shared-drafts.js";
import {
  sharedDraftLocalKey,
  prepareSharedLocalDraft,
  reconcileSharedLocalDraft,
  writeSharedLocalDraft,
  readSharedLocalDraft,
  dismissSharedLocalDraft,
} from "../apps/web/src/shared-drafts-local.js";
const memory = () => {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
};
const draft = (content: string) => ({
  content,
  epoch: "original-epoch",
  at: "2026-10-15T00:00:00.000Z",
});
describe("共同文稿前端本地恢复与预览", () => {
  it("离线稿刷新后保留，重新拉取服务稿不会自动提交或盖掉恢复稿", () => {
    const storage = memory(),
      key = sharedDraftLocalKey("https://example.test", "task-1", "user-1");
    writeSharedLocalDraft(key, draft("离线修改"), storage);
    expect(prepareSharedLocalDraft(key, storage)?.content).toBe("离线修改");
    const pending = reconcileSharedLocalDraft(key, "同伴的新稿", storage);
    expect(pending?.content).toBe("离线修改");
    writeSharedLocalDraft(key, draft("同伴的新稿"), storage);
    expect(reconcileSharedLocalDraft(key, "同伴的新稿", storage)?.content).toBe(
      "离线修改",
    );
    expect(readSharedLocalDraft(`${key}:recovery`, storage)?.content).toBe(
      "离线修改",
    );
    dismissSharedLocalDraft(key, pending!, storage);
    expect(
      reconcileSharedLocalDraft(key, "同伴的新稿", storage),
    ).toBeUndefined();
  });
  it("换账号、来源和任务后都使用独立键，旧身份稿不会成为新账号的输入", () => {
    const storage = memory(),
      old = sharedDraftLocalKey("https://one.test", "task-1", "user-1");
    writeSharedLocalDraft(old, draft("私有旧稿"), storage);
    for (const key of [
      sharedDraftLocalKey("https://one.test", "task-1", "user-2"),
      sharedDraftLocalKey("https://one.test", "task-2", "user-1"),
      sharedDraftLocalKey("https://two.test", "task-1", "user-1"),
    ])
      expect(prepareSharedLocalDraft(key, storage)).toBeUndefined();
    expect(readSharedLocalDraft(old, storage)?.content).toBe("私有旧稿");
  });
  it("恢复稿整理后单独持久化，服务稿继续更新与刷新不会盖掉本人整理", () => {
    const storage = memory(),
      key = sharedDraftLocalKey("https://example.test", "task", "user");
    writeSharedLocalDraft(key, draft("离线原稿"), storage);
    prepareSharedLocalDraft(key, storage);
    writeSharedLocalDraft(
      `${key}:recovery`,
      draft("本人整理后的恢复稿"),
      storage,
    );
    writeSharedLocalDraft(key, draft("同伴后来的服务稿"), storage);
    prepareSharedLocalDraft(key, storage);
    expect(
      reconcileSharedLocalDraft(key, "同伴后来的服务稿", storage)?.content,
    ).toBe("本人整理后的恢复稿");
  });
  it("已与服务一致的本地稿不会重复提示，损坏和超限输入被拒绝", () => {
    const storage = memory(),
      key = "key";
    writeSharedLocalDraft(key, draft("已保存"), storage);
    prepareSharedLocalDraft(key, storage);
    expect(reconcileSharedLocalDraft(key, "已保存", storage)).toBeUndefined();
    expect(storage.getItem(`${key}:recovery`)).toBeNull();
    expect(() =>
      writeSharedLocalDraft(key, draft("中".repeat(70_000)), storage),
    ).toThrow("限制");
    storage.setItem(key, "{broken");
    expect(readSharedLocalDraft(key, storage)).toBeUndefined();
  });
  it("预览保留正文且默认转义HTML；宿主Markdown渲染接口接收准确当前正文", () => {
    const content = "# 标题\n<script>alert(1)</script>";
    const safe = renderToStaticMarkup(
      createElement(SharedDraftPreview, { content }),
    );
    expect(safe).toContain("&lt;script&gt;");
    expect(safe).not.toContain("<script>");
    const rendered = renderToStaticMarkup(
      createElement(SharedDraftPreview, {
        content,
        renderMarkdown: (value) => createElement("article", null, value),
      }),
    );
    expect(rendered).toContain("<article># 标题");
  });
  it("初次组件渲染不会把未认证内容当成功，也不显示其他账号的恢复稿", () => {
    const html = renderToStaticMarkup(
      createElement(SharedDraftEditor, {
        taskId: "task",
        userId: "new-user",
        request: async () => {
          throw Error("不应在服务器渲染时请求");
        },
        onSaveSnapshot: async () => {},
      }),
    );
    expect(html).toContain("正在连接共同文稿");
    expect(html).toContain("保存固定版本");
    expect(html).toContain("disabled");
    expect(html).not.toContain("已保存到共享服务");
    expect(html).not.toContain("私有旧稿");
  });
});
