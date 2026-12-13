import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makePasswordRecord } from './server.mjs';

// Password is read from stdin, never command arguments or console output.
export async function writePasswordFile(destination, password) {
  if (!path.isAbsolute(destination)) throw new Error('Use an absolute destination');
  const record = await makePasswordRecord(password);
  await fs.writeFile(destination, `${JSON.stringify(record)}\n`, { flag: 'wx', mode: 0o600 });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const destination = process.argv[2];
    if (!destination || process.argv.length !== 3) throw new Error('Provide output path only');
    let buffer = Buffer.alloc(0);
    for await (const chunk of process.stdin) {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 258) throw new Error('Password too long');
    }
    const password = buffer.toString('utf8').replace(/\r?\n$/, '');
    await writePasswordFile(destination, password);
    buffer.fill(0);
    process.stdout.write('Password hash saved with private permissions.\n');
  } catch { process.stderr.write('Password setup failed; no existing password file was overwritten.\n'); process.exitCode = 1; }
}
