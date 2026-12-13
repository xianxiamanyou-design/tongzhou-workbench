/** Intentionally defective, standalone, non-sensitive fixture. Never platform source. */
export const staticSample: Record<string, string> = {
  "index.html":
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>专注计数</title><link rel="stylesheet" href="style.css"></head><body><main><h1>专注计数</h1><p>每点击一次，记录一次专注。</p><output id="count" aria-live="polite">0</output><div><button id="add">记录一次</button><button id="clear">清除</button></div></main><script src="app.js"></script></body></html>',
  "style.css":
    "body{font:18px system-ui;background:#edf3f0;color:#16382f;margin:0}main{max-width:540px;margin:10vh auto;padding:24px}output{display:block;font-size:64px;margin:30px 0}button{font:inherit;padding:12px 18px;margin:6px;border:1px solid #397867;border-radius:10px;background:white}",
  "app.js":
    "let count = 0; const output = document.querySelector('#count');\ndocument.querySelector('#add').addEventListener('click', () => { count += 2; output.textContent = String(count); });\ndocument.querySelector('#clear').addEventListener('click', () => { count = 0; output.textContent = String(count); });\n",
};
