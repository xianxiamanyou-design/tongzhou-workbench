import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createHash } from "node:crypto";

const processMock = vi.hoisted(() => ({ spawn: vi.fn(), execFile: vi.fn() }));
vi.mock("node:child_process", () => processMock);
import { ContainerBrowserSession } from "../apps/worker/src/browser-container.js";

let child: any;
let stopCalls: string[][];
const image = `relay/browser@sha256:${"a".repeat(64)}`;
beforeEach(() => {
  stopCalls = [];
  child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => {
      child.signalCode = "SIGTERM";
      child.emit("exit", null, "SIGTERM");
      return true;
    }),
  });
  processMock.spawn.mockReturnValue(child);
  processMock.execFile.mockImplementation((_file, args, _options, callback) => {
    stopCalls.push(args);
    // The production execFile has Node's custom promisify result shape.
    callback(null, { stdout: "[]", stderr: "" });
  });
});
afterEach(() => vi.useRealTimers());
function session(check = () => {}, record = (..._args: any[]) => {}) {
  const bytes = Buffer.from("<button>test</button>");
  return new ContainerBrowserSession(
    image,
    [
      {
        path: "index.html",
        bytes,
        hash: createHash("sha256").update(bytes).digest("hex"),
      },
    ],
    check,
    record,
    () => {},
    () => {},
  );
}
function respond(transform = (m: any) => m) {
  child.stdin.on("data", (bytes: Buffer) => {
    const message = JSON.parse(bytes.toString());
    child.stdout.write(
      JSON.stringify(
        transform({
          protocol: 1,
          runId: message.runId,
          sequence: message.sequence,
          result: { ok: true },
          evidence: [],
        }),
      ) + "\n",
    );
  });
}
it("opens through the bounded protocol and revokes actions before stopping", async () => {
  respond();
  const s = session();
  await s.open("index.html");
  const closing = s.close();
  await expect(s.action({ action: "snapshot" })).rejects.toThrow("closed");
  await closing;
  expect(stopCalls[0]).toEqual(["stop", "--time", "3", s.name]);
  expect(stopCalls[1]).toEqual(["list", "--format", "json"]);
  await s.close();
  expect(stopCalls).toHaveLength(2);
});
it("foreign responses fail and cannot become successful actions", async () => {
  respond((m) => ({ ...m, sequence: 99 }));
  const s = session();
  await expect(s.open("index.html")).rejects.toThrow(
    "Unexpected browser response",
  );
  await s.close();
});
it("revoked permission rejects a later response", async () => {
  let allowed = true;
  respond();
  const s = session(() => {
    if (!allowed) throw Error("revoked");
  });
  await s.open("index.html");
  allowed = false;
  await expect(s.action({ action: "snapshot" })).rejects.toThrow("revoked");
  await s.close();
});
it("still stops the instance if its launcher fails to exit", async () => {
  vi.useFakeTimers();
  respond();
  child.kill.mockImplementation(() => true);
  const s = session();
  await s.open("index.html");
  const closing = s.close();
  const rejected = expect(closing).rejects.toThrow("launcher exit unverified");
  await vi.advanceTimersByTimeAsync(5000);
  await rejected;
  expect(stopCalls[0]).toEqual(["stop", "--time", "3", s.name]);
});
it("cannot confirm stopping when the instance remains in inventory", async () => {
  respond();
  const s = session();
  await s.open("index.html");
  processMock.execFile.mockImplementation((_file, args, _options, callback) => {
    callback(null, {
      stdout: JSON.stringify([{ id: s.name, configuration: { id: s.name } }]),
    });
  });
  await expect(s.close()).rejects.toThrow("termination unverified");
  await expect(s.close()).rejects.toThrow("termination unverified");
});
it("cannot confirm stopping when inventory cannot be read", async () => {
  respond();
  const s = session();
  await s.open("index.html");
  processMock.execFile.mockImplementation(
    (_file, _args, _options, callback) => {
      callback(Error("inventory unavailable"));
    },
  );
  await expect(s.close()).rejects.toThrow("inventory unavailable");
});
it("rejects malformed image results instead of publishing them", async () => {
  respond((m) =>
    m.sequence === 1 ? m : { ...m, result: { imageBase64: "!" } },
  );
  const s = session();
  await s.open("index.html");
  await expect(s.action({ action: "screenshot" })).rejects.toThrow(
    "Invalid screenshot",
  );
  await s.close();
});
it("binds evidence to host-requested inputs rather than renderer supplied conditions", async () => {
  const record = vi.fn();
  respond((m) =>
    m.sequence === 1
      ? m
      : {
          ...m,
          evidence: [
            {
              type: "action",
              action: "assert_value",
              result: '{"passed":false}',
              passed: false,
            },
          ],
        },
  );
  const s = session(() => {}, record);
  await s.open("index.html");
  const input = { action: "assert_value", ref: "e1-0", value: "expected" };
  await s.action(input);
  expect(record).toHaveBeenCalledWith(
    "assert_value",
    '{"passed":false}',
    false,
    input,
  );
  await s.close();
});
it("rejects mismatched action evidence", async () => {
  respond((m) =>
    m.sequence === 1
      ? m
      : {
          ...m,
          evidence: [{ type: "action", action: "click", result: "invented" }],
        },
  );
  const s = session();
  await s.open("index.html");
  await expect(s.action({ action: "snapshot" })).rejects.toThrow(
    "does not match",
  );
  await s.close();
});
