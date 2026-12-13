import { it, expect } from "vitest";
import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import {
  createToolBridge,
  callToolBridge,
} from "../apps/worker/src/tool-bridge.js";
import { mcpRequest } from "../apps/worker/src/mcp-stdio.js";
import { validateWindowsToolPipeSecurity } from '../apps/worker/src/windows-tool-pipe.js';

it("private bridge forwards only to the bound tool and rejects another run token", async () => {
  const calls: unknown[] = [];
  const a = await createToolBridge(async (args) => {
    calls.push(args);
    return { saved: true };
  });
  const b = await createToolBridge(async () => ({}));
  try {
    if (process.platform === 'win32') {
      // Actual DACL read back from the live .NET pipe, not POSIX mode bits.
      expect(validateWindowsToolPipeSecurity(a.security)).toEqual(a.security);
      expect(a.path).toMatch(/^\\\\\.\\pipe\\tongzhou-tool-[a-f0-9]{32}$/);
    } else {
      expect((await stat(dirname(a.path))).mode & 0o777).toBe(0o700);
      expect((await stat(a.path)).mode & 0o777).toBe(0o600);
    }
    await expect(
      callToolBridge(a.path, b.token, { action: "write" }),
    ).rejects.toThrow("授权失效");
    expect(calls).toHaveLength(0);
    expect(
      await callToolBridge(a.path, a.token, {
        action: "read",
        path: "document.md",
      }),
    ).toEqual({ saved: true });
    expect(calls).toEqual([{ action: "read", path: "document.md" }]);
    await expect(
      callToolBridge(a.path, a.token, { content: "x".repeat(1024 * 1024) }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(1);
  } finally {
    await a.close();
    await b.close();
  }
  await expect(stat(a.path)).rejects.toThrow();
  await expect(callToolBridge(a.path, a.token, {})).rejects.toThrow('授权失效');
});

it('private Windows pipe policy rejects broad, foreign, inherited or incomplete ACL reports', () => {
  const currentSid = 'S-1-5-21-1-2-3-1001';
  const report = { currentSid, ownerSid: currentSid, protected: true,
    rules: [currentSid, 'S-1-5-18', 'S-1-5-32-544'].map(sid => ({ sid, type: 'Allow', rights: 2032031 })) };
  expect(validateWindowsToolPipeSecurity(report)).toEqual(report);
  for (const sid of ['S-1-1-0', 'S-1-5-11', 'S-1-5-21-1-2-3-1002'])
    expect(() => validateWindowsToolPipeSecurity({ ...report, rules: [report.rules[0], report.rules[1], { ...report.rules[2], sid }] })).toThrow();
  expect(() => validateWindowsToolPipeSecurity({ ...report, protected: false })).toThrow();
  expect(() => validateWindowsToolPipeSecurity({ ...report, rules: report.rules.slice(0, 2) })).toThrow();
  expect(() => validateWindowsToolPipeSecurity({ ...report, ownerSid: 'S-1-5-18' })).toThrow();
});

it("revocation drops late results and denies all future tool requests", async () => {
  let release!: () => void, entered!: () => void;
  const inside = new Promise<void>((r) => {
    entered = r;
  });
  const bridge = await createToolBridge(async () => {
    entered();
    await new Promise<void>((r) => {
      release = r;
    });
    return "late";
  });
  try {
    const pending = callToolBridge(bridge.path, bridge.token, {}).catch(
      (e) => e,
    );
    await inside;
    bridge.revoke();
    release();
    expect(await pending).toBeInstanceOf(Error);
    await expect(
      callToolBridge(bridge.path, bridge.token, {}),
    ).rejects.toThrow();
  } finally {
    await bridge.close();
  }
});

it("MCP has no shell or file-root API and sanitizes delegated failures", async () => {
  let calls = 0;
  const tool = async () => {
    calls++;
    throw Error("secret private path");
  };
  const ask = (method: string, params = {}) =>
    mcpRequest({ jsonrpc: "2.0", id: 1, method, params }, tool);
  const listed: any = await ask("tools/list");
  expect(listed.result.tools.map((t: any) => t.name)).toEqual([
    "workbench_tool",
  ]);
  expect(await ask("tools/call", { name: "shell" })).toMatchObject({
    error: { code: -32601 },
  });
  expect(await ask("roots/list")).toMatchObject({ error: { code: -32601 } });
  expect(calls).toBe(0);
  const rejected = await ask("tools/call", {
    name: "workbench_tool",
    arguments: { action: "read", path: "../credential" },
  });
  expect((rejected as any).result.isError).toBe(true);
  expect(JSON.stringify(rejected)).not.toContain("secret private path");
  expect(calls).toBe(1);
});
