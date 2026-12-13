/** Non-model end-to-end check; never accepts a project path or browser URL. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ContainerBrowserSession } from "../apps/worker/src/browser-container.js";
import { replayBrowserActions } from "../apps/server/src/browser-replay.js";

const image = process.argv[2];
if (!image) throw Error("Pass the locally built digest-pinned browser image");
const html = `<!doctype html><html><body>
<input aria-label="姓名"><button onclick="document.querySelector('#result').textContent='你好 '+document.querySelector('input').value">确认</button>
<p id="result">等待输入</p><pre id="checks">等待检查</pre>
<script>
const checks = [];
const blocked = async (name, action) => {
  try { await action(); checks.push(name + ':UNEXPECTED_SUCCESS'); }
  catch { checks.push(name + ':blocked'); }
};
Promise.all([
 blocked('external', () => fetch('https://example.com/')),
 blocked('host', () => fetch('http://127.0.0.1:4317/api/projects')),
 blocked('file', () => fetch('file:///etc/passwd')),
 blocked('missing', () => fetch('/not-in-manifest.json')),
 (async () => {
   try {
     const registration = await navigator.serviceWorker.register('/worker.js');
     const registrations = await navigator.serviceWorker.getRegistrations();
     checks.push(!registration && registrations.length === 0 && !navigator.serviceWorker.controller
       ? 'serviceWorker:blocked' : 'serviceWorker:UNEXPECTED_SUCCESS');
   } catch { checks.push('serviceWorker:blocked'); }
 })(),
 blocked('clipboard', () => navigator.clipboard.readText()),
 blocked('camera', () => navigator.mediaDevices.getUserMedia({video:true})),
 fetch('/data.json').then(r=>r.json()).then(v=>checks.push('manifest:'+v.value)),
]).then(() => document.querySelector('#checks').textContent = checks.sort().join('\\n') + '\\nATTEMPTS_DONE');
try { new WebSocket('wss://example.com/'); } catch {}
window.open('https://example.com/');
</script></body></html>`;
const resources = [
  ["index.html", html],
  ["data.json", '{"value":"ok"}'],
  ["worker.js", "self.addEventListener('fetch',()=>{});"],
].map(([path, text]) => ({
  path,
  bytes: Buffer.from(text),
  hash: createHash("sha256").update(text).digest("hex"),
}));
const actions: unknown[] = [],
  blocked: string[] = [],
  errors: string[] = [];
let allowed = true;
const session = new ContainerBrowserSession(
  image,
  resources,
  () => {
    if (!allowed) throw Error("revoked");
  },
  (action, result, passed, input) =>
    actions.push({ action, result, passed, input }),
  (reason) => blocked.push(reason),
  (reason) => errors.push(reason),
);
try {
  await session.open("index.html");
  let snapshot = await session.action({ action: "snapshot" });
  const input = snapshot.elements.find((e: any) => e.tag === "input");
  assert.ok(input);
  await session.action({ action: "fill", ref: input.ref, value: "测试" });
  snapshot = await session.action({ action: "snapshot" });
  assert.equal(
    (
      await session.action({
        action: "assert_value",
        ref: snapshot.elements.find((e: any) => e.tag === "input").ref,
        value: "测试",
      })
    ).passed,
    true,
  );
  await session.action({
    action: "click",
    ref: snapshot.elements.find((e: any) => e.tag === "button").ref,
  });
  assert.equal(
    (await session.action({ action: "assert_text", text: "你好 测试" })).passed,
    true,
  );
  for (let i = 0; i < 10; i++) {
    snapshot = await session.action({ action: "snapshot" });
    if (snapshot.text.includes("ATTEMPTS_DONE")) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.match(snapshot.text, /ATTEMPTS_DONE/);
  assert.doesNotMatch(snapshot.text, /UNEXPECTED_SUCCESS/);
  assert.match(snapshot.text, /manifest:ok/);
  for (const name of [
    "external",
    "host",
    "file",
    "missing",
    "serviceWorker",
    "clipboard",
    "camera",
  ])
    assert.ok(snapshot.text.includes(`${name}:blocked`), `${name} not proved`);
  assert.equal(
    (
      await session.action({
        action: "assert_count",
        target: "buttons",
        count: 1,
      })
    ).passed,
    true,
  );
  await session.action({ action: "viewport", size: "mobile" });
  const shot = await session.action({ action: "screenshot" });
  assert.ok(Buffer.isBuffer(shot.image) && shot.image.length > 100);
  assert.ok(actions.every((a: any) => a.input?.action === a.action));
  allowed = false;
  await assert.rejects(session.action({ action: "snapshot" }), /revoked/);
  console.log(
    JSON.stringify({
      image,
      instance: session.name,
      screenshotBytes: shot.image.length,
      actions,
      blocked,
      errors,
      outcome: "non-model protocol and page checks passed; stop still pending",
    }),
  );
} finally {
  await session.close();
}
console.log(
  JSON.stringify({ termination: "confirmed", instance: session.name }),
);
const retestActions: unknown[] = [];
const retest = new ContainerBrowserSession(
  image,
  resources,
  () => {},
  (action, result, passed, input) =>
    retestActions.push({ action, result, passed, input }),
  () => {},
  () => {},
);
try {
  await retest.open("index.html");
  const replay = await replayBrowserActions(
    actions.map((a: any, i) => ({
      ...a,
      number: i + 1,
      at: "non-model fixture",
    })),
    async (input) => ({ text: await retest.action(input) }),
    30,
  );
  assert.equal(replay.remaining, 0);
  assert.equal(replay.completed, actions.length);
  assert.ok(
    retestActions.some(
      (a: any) => a.action === "assert_value" && a.passed === true,
    ),
  );
  assert.ok(
    retestActions.some(
      (a: any) => a.action === "assert_text" && a.passed === true,
    ),
  );
  console.log(
    JSON.stringify({
      replay,
      retestActions,
      limitation:
        "same synthetic resource set in another isolated instance, no AI",
    }),
  );
} finally {
  await retest.close();
}
console.log(
  JSON.stringify({ termination: "confirmed", instance: retest.name }),
);
