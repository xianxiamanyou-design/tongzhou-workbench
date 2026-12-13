import { describe, expect, test } from "vitest";
import { shouldSendChatMessage } from "../apps/web/src/chat-input.js";

describe("聊天输入键盘规则", () => {
  test("普通回车发送，换行与中文输入法选字不会发送", () => {
    expect(
      shouldSendChatMessage(
        { key: "Enter", shiftKey: false, nativeEvent: { isComposing: false } },
        false,
      ),
    ).toBe(true);
    expect(
      shouldSendChatMessage(
        { key: "Enter", shiftKey: true, nativeEvent: { isComposing: false } },
        false,
      ),
    ).toBe(false);
    expect(
      shouldSendChatMessage(
        { key: "Enter", shiftKey: false, nativeEvent: { isComposing: true } },
        false,
      ),
    ).toBe(false);
    expect(
      shouldSendChatMessage(
        { key: "Enter", shiftKey: false, nativeEvent: { isComposing: false } },
        true,
      ),
    ).toBe(false);
  });
});
