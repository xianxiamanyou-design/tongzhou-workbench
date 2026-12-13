// App Server dynamic tool images can be flattened into a string by Codex's
// code-mode wrapper. Do not assume an MCP CallToolResult with a .content array.
// Keep the executable example testable without invoking a model.
export const BROWSER_SCREENSHOT_EXAMPLE = `const result = await tools.browser_tool({action:"screenshot"});
if (typeof result === "string") {
  const match = result.match(/data:image\\/png;base64,[A-Za-z0-9+/=]+/);
  if (match) image({image_url:match[0],detail:"original"});
  else text("Screenshot image payload unavailable; visual inspection is unverified.");
} else {
  const items = Array.isArray(result) ? result : result?.contentItems ?? result?.content ?? [];
  let emitted = false;
  for (const item of items) {
    if (item.type === "inputImage" && item.imageUrl) { image({image_url:item.imageUrl,detail:"original"}); emitted = true; }
    else if (item.type === "image" && item.data && item.mimeType) { image(item); emitted = true; }
  }
  if (!emitted) text("Screenshot image payload unavailable; visual inspection is unverified.");
}`;

export const BROWSER_TOOL_DESCRIPTION = `Inspect only the authorized page using structured actions. No arbitrary URLs or JavaScript. Screenshots contain image payloads, not just metadata. When using the exec/code-mode wrapper, the result may be a STRING containing JSON metadata followed by a PNG data URL, NOT an MCP .content array. You MUST emit the image via image() to see it; text() alone does not display the image. Do not print base64, JSON.stringify the image, or claim visual inspection without viewing it. Use this exact screenshot pattern:
${BROWSER_SCREENSHOT_EXAMPLE}`;
