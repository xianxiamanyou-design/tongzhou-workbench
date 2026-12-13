import { expect, it } from "vitest";
import { BROWSER_SCREENSHOT_EXAMPLE } from "../apps/worker/src/browser-image-guidance.js";

const url = "data:image/png;base64,aGVsbG8=";
async function render(result: unknown) {
  const images: unknown[] = [], texts: unknown[] = [];
  const execute = new Function("tools", "image", "text", `return (async () => {${BROWSER_SCREENSHOT_EXAMPLE}})()`);
  await execute({browser_tool: async () => result}, (v: unknown) => images.push(v), (v: unknown) => texts.push(v));
  return {images, texts};
}
it("emits flattened App Server PNG as an image, without printing base64", async () => {
  const result = await render(`{"screenshot":"fixture","hash":"fixed"}\n${url}`);
  expect(result.images).toEqual([{image_url:url, detail:"original"}]);
  expect(result.texts).toEqual([]);
});
it("also handles native structured and MCP image results", async () => {
  expect((await render({contentItems:[{type:"inputImage", imageUrl:url}]})).images).toHaveLength(1);
  expect((await render({content:[{type:"image", data:"aGVsbG8=", mimeType:"image/png"}]})).images).toHaveLength(1);
});
it("missing or malformed image does not silently become visual evidence", async () => {
  for (const input of [undefined, {}, "metadata only", "data:image/png;base64,"]) {
    const result = await render(input);
    expect(result.images).toEqual([]);
    expect(result.texts).toEqual(["Screenshot image payload unavailable; visual inspection is unverified."]);
  }
});
