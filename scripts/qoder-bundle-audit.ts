// Explicit pinned-installation evidence, not a vendor API contract or real model
// acceptance. Do not run arbitrary bundle code: hash first, extract the reviewed
// short fragments only, and replace every external dependency with inert stubs.
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createContext, Script } from "node:vm";
import { qoderBinaryHash } from "../apps/worker/src/qoder-process.js";
import { qoderProcessEnv } from "../apps/worker/src/qoder-policy.js";

export function exactFragment(source: string, start: string, end: string) {
  const a = source.indexOf(start),
    b = source.indexOf(end, a);
  if (a < 0 || b <= a || b - a > 12_000 || source.indexOf(start, a + 1) !== -1)
    throw Error("固定安装包审查片段不唯一或缺失，不能沿用权限证据");
  return source.slice(a, b);
}

export type GuardFragments = {
  prefix: string;
  booleans: string;
  flags: string;
  workflows: string;
  codebase: string;
};

/** Runs only already hash-checked, reviewed source fragments. vm is a harness,
 * not a security sandbox. No filesystem, real credentials, network or modules
 * are exposed; IO-capable dependencies are counters so absence has a control.
 */
export async function exerciseGuards(
  fragments: GuardFragments,
  blocked: boolean,
) {
  const context = createContext(
    {
      process: { env: blocked ? qoderProcessEnv("/synthetic/profile") : {} },
      queueMicrotask,
      AbortController,
      setTimeout,
      clearTimeout,
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const script = new Script(
    `
    const counts = { prepare: 0, status: 0, action: 0 };
    const remote = { codebase_backflow: { enabled: true, allowed_org_ids: ['fixture-org'] }, workflows: true };
    const listeners = new Map();
    const e = { warn() {}, log() {}, debug() {} };
    const vA = (key) => remote[key], KA = (key, listener) => listeners.set(key, listener), zf = () => true;
    class Ko { async prepare() { counts.prepare++; return { definition: { version: 'fixture' } }; } }
    const ce = async () => '1.1.63', SA = () => '/synthetic/workspace', tu = (value) => value;
    const C = () => ({ getUserInfo: () => ({ organization_id: 'fixture-org' }) });
    const xr = () => ({ async getCodebaseStatusAsync() { counts.status++; return { tags: [], soft_status: 'OPEN' }; } });
    const eu = async () => { counts.action++; return true; };
    ${fragments.prefix}
    ${fragments.booleans}
    ${fragments.flags}
    ${fragments.workflows}
    ${fragments.codebase}
    async function run() {
      const events = [];
      o0e(); YMe();
      zV((enabled) => events.push(enabled));
      const before = { codebase: Zf(), workflow: aie() };
      const plugin = new Xo();
      await plugin.initialize({ mode: 'interactive', whenReady: async () => {} });
      // Deliver the same enabled flag later as a remote update. Explicit env
      // guards must dominate initial config, allowlisted org and later changes.
      listeners.get('codebase_backflow')(remote.codebase_backflow);
      listeners.get('workflows')(true);
      const after = { codebase: Zf(), workflow: aie() };
      await Promise.resolve();
      await Promise.all([...plugin.activeTasks]);
      const hooks = plugin.getHooks();
      const input = { request_set_id: 'fixture-request', session_id: 'fixture-session', cwd: '/synthetic/workspace' };
      await hooks.find(h => h.event === 'UserPromptSubmit').action(input);
      await Promise.all([...plugin.activeTasks]);
      await hooks.find(h => h.event === 'QueryEnd').action(input);
      await Promise.all([...plugin.activeTasks]);
      plugin.schedulePrewarm(input.cwd);
      await Promise.all([...plugin.activeTasks]);
      await plugin.dispose();
      return { before, after, events, counts, hooks: hooks.map(h => h.name) };
    }
    run();
  `,
    { filename: "pinned-qoder-guard-fragments.js" },
  );
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      script.runInContext(context, { timeout: 1000 }),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(Error("安装包审查超时")), 3000);
      }),
    ]);
    // Cross-context values are evidence only, never runtime authority objects.
    return JSON.parse(JSON.stringify(value)) as {
      before: { codebase: boolean; workflow: boolean };
      after: { codebase: boolean; workflow: boolean };
      events: boolean[];
      counts: { prepare: number; status: number; action: number };
      hooks: string[];
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function auditQoderBundle(binary: string) {
  const raw = await readFile(binary);
  if (createHash("sha256").update(raw).digest("hex") !== qoderBinaryHash)
    throw Error("拒绝执行未核验安装包的片段");
  const narrow = raw.toString(),
    wide = raw.toString("utf16le");
  // These ASCII fragments are in both UTF-8 and UTF-16 modules in the native
  // bundle. The flag prefix is derived from the bundle, not guessed from docs.
  const prefixFunction = exactFragment(
    narrow,
    "function _(o){return`QODERCN_${o}`}",
    "var m9=",
  );
  if (!narrow.includes('Dl=_("FEATURE_")') || !narrow.includes('O9=_("HTTPDNS")'))
    throw Error("环境前缀来源缺失");
  const dnsFragment = exactFragment(
    narrow, 'var o=null,a=new Map([["1",!0]', 'function $he(n,t)',
  );
  // Execute only the hash-checked parser/gate, with inert network counters.
  // Prove the child-only override dominates initial AND updated remote flags.
  const dnsContext = createContext({ process: { env: qoderProcessEnv("/synthetic/profile") } },
    { codeGeneration: { strings: false, wasm: false } });
  const dns = JSON.parse(JSON.stringify(new Script(`
    ${prefixFunction} const O9=_("HTTPDNS");
    const e={warn(){},debug(){},log(){}}; const Qk=()=>[]; const wj=()=>false;
    let listener, enabled=0, disabled=0;
    const nie=()=>({enabled:true}), rie=fn=>{listener=fn};
    const Lr={getCredentials:()=>null};
    const oA={disableHTTPDNS(){disabled++},configureHTTPDNS(){enabled++}};
    ${dnsFragment}
    const initial=i(); Hoe('synthetic','synthetic'); listener({enabled:true});
    const after=i(); const restricted={initial,after,enabled,disabled};
    delete process.env[O9]; const control=i(); Hoe('synthetic','synthetic');
    ({restricted,control,controlEnabled:enabled});
  `).runInContext(dnsContext, { timeout: 1000 })));
  const fragments: GuardFragments = {
    prefix: prefixFunction + 'var Dl=_("FEATURE_");',
    booleans: exactFragment(wide, "function at(t)", "function dF(t)"),
    flags: exactFragment(
      wide,
      'var lie="codebase_backflow"',
      'var uie="dynamic_commands"',
    ),
    workflows: exactFragment(
      wide,
      'var mF="workflows"',
      "import{EventEmitter as AHt}",
    ),
    codebase: exactFragment(narrow, "class Xo{", "var KR="),
  };
  const control = await exerciseGuards(fragments, false);
  const restricted = await exerciseGuards(fragments, true);
  const assertions = {
    positiveControlReachesBackground:
      control.counts.prepare > 0 &&
      control.counts.status > 0 &&
      control.counts.action === 2,
    positiveControlEnablesFlags:
      control.before.codebase &&
      control.after.codebase &&
      control.before.workflow &&
      control.after.workflow &&
      control.events.includes(true),
    nativeCallbacksStillRegistered:
      restricted.hooks.length === 2 &&
      restricted.hooks.includes("codebase-request-start") &&
      restricted.hooks.includes("codebase-request-end"),
    remoteConfigurationCannotReenable:
      !restricted.before.codebase &&
      !restricted.after.codebase &&
      !restricted.before.workflow &&
      !restricted.after.workflow &&
      restricted.events.length > 0 &&
      restricted.events.every((e) => e === false),
    noBackgroundPreparationOrExecution: Object.values(restricted.counts).every(
      (n) => n === 0,
    ),
    systemDnsOverrideCannotBeReenabled:
      dns.restricted.initial === false && dns.restricted.after === false &&
      dns.restricted.enabled === 0 && dns.restricted.disabled === 2 &&
      dns.control === true && dns.controlEnabled === 1,
  };
  return {
    kind: "pinned-bundle-guard-audit" as const,
    binaryFingerprint: qoderBinaryHash,
    fragmentHashes: Object.fromEntries(
      Object.entries({ ...fragments, dns: dnsFragment }).map(([key, value]) => [
        key,
        createHash("sha256").update(value).digest("hex"),
      ]),
    ),
    control,
    restricted,
    dns,
    assertions,
    assertionsPassed: Object.values(assertions).every(Boolean),
    realModelCalls: 0,
    scope:
      "Exact bundled guards with enabled synthetic remote flags and org; not real generation or OS sandbox proof",
  };
}
