import { it, expect } from "vitest";
import { mkdtemp, writeFile, readFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { inspectQoderCN } from "../apps/worker/src/qoder-inspection.js";
import { qoderProcessConfig, qoderRelease } from "../apps/worker/src/qoder-process.js";
import { mkdir } from "node:fs/promises";

it("missing CN installation is not inferred from global Qoder or desktop login", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-qoder-check-"));
  await writeFile(join(root, "qoder"), "global", { mode: 0o700 });
  expect(await inspectQoderCN(root)).toMatchObject({ installed: false, authenticated: null,
    executable: false, protocolChecked: false, modelCatalogChecked: false, models: [] });
});
it.each(["qodercn", "qoderclicn"])("%s inventory hashes bytes but never executes or claims authentication", async (name) => {
  const root = await mkdtemp(join(tmpdir(), "relay-qoder-check-"));
  const marker = join(root, "executed");
  // An inventory sample is never an authenticated/executable Agent. Windows
  // requires the native filename and PE magic; POSIX still checks X_OK.
  const source = process.platform === 'win32' ? `MZ synthetic inventory; never execute ${marker}` : `#!/bin/sh\ntouch '${marker}'\n`;
  await writeFile(join(root, process.platform === 'win32' ? `${name}.exe` : name), source, { mode: 0o700 });
  const result = await inspectQoderCN(root);
  expect(result).toMatchObject({ installed: true, authenticated: null, protocolChecked: false,
    executable: false, realTaskVerified: false,
    binaryFingerprint: createHash("sha256").update(source).digest("hex") });
  expect(JSON.stringify(result)).not.toContain(root);
  await expect(readFile(marker)).rejects.toThrow();
});
it("nonexecutable file and broken symlink are not installations", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-qoder-check-"));
  await writeFile(join(root, "qodercn"), "not executable", { mode: 0o600 });
  await symlink(join(root, "missing"), join(root, "qoderclicn"));
  if (process.platform === 'win32') await writeFile(join(root, 'qodercn.exe'), 'not a PE executable');
  expect((await inspectQoderCN(root)).installed).toBe(false);
  expect((await inspectQoderCN(".:relative-directory")).installed).toBe(false);
});

it("unverified CLI bytes cannot launch or initialize an authentication profile", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-qoder-pin-"));
  const directory = join(root, "tools", `qoder-cn-${qoderRelease}`);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "qoderclicn"), "#!/bin/sh\nexit 0", { mode: 0o700 });
  await expect(qoderProcessConfig(root)).rejects.toThrow("禁止自动换入口");
  await expect(readFile(join(root, "agent-profiles/qoder-cn"))).rejects.toThrow();
});
