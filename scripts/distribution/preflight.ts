/** Candidate-only database migration. Never creates an Engine, port or Agent. */
import { DatabaseSync } from 'node:sqlite';
import { lstat } from 'node:fs/promises';
import { join, resolve, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Store } from '../../apps/server/src/store.js';

export interface DataReport {
  schemaVersion: number;
  users: number;
  projects: number;
  tasks: number;
  versions: number;
  runs: number;
}

export async function inspectDistributionData(directory: string): Promise<{ report: DataReport; records: string[] }> {
  const file = join(directory, 'data', 'workbench.sqlite');
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw Error('数据文件必须是普通文件');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if ((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check !== 'ok') throw Error('数据库完整性检查失败');
    const rows = db.prepare('SELECT kind,id,body FROM objects').all() as { kind: string; id: string; body:string }[];
    const count = (kind: string) => rows.filter(row => row.kind === kind).length;
    return {
      report: {
        schemaVersion: (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
        users: count('user'), projects: count('project'), tasks: count('task'), versions: count('version'), runs: count('run'),
      },
      // Restore intentionally removes ephemeral authentication/cache records.
      records: rows.filter(row => !['session', 'bootstrap', 'product_inspection', 'browser_environment', 'social_work_preview', 'social_work_result', 'social_attachment_upload'].includes(row.kind) &&
          (row.kind!=='social_attachment'||JSON.parse(row.body).state==='bound'))
        .map(row => JSON.stringify([row.kind, row.id])).sort(),
    };
  } finally { db.close(); }
}

export async function preflightDistributionData(directory: string): Promise<DataReport> {
  if (!isAbsolute(directory)) throw Error('预检需要绝对数据路径');
  // Store alone runs the candidate version's migrations. The lifecycle supplies
  // a fresh/restored copy, never the prior activation's live database.
  const store = new Store(join(directory, 'data'));
  store.close();
  return (await inspectDistributionData(directory)).report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 4 || process.argv[2] !== '--data') throw Error('预检参数无效');
    const report = await preflightDistributionData(process.argv[3]!);
    process.stdout.write(JSON.stringify(report) + '\n');
  } catch {
    // Child diagnostics never echo account bodies, credentials or arbitrary OS
    // errors. Parent retains the candidate and reports a fixed failure message.
    process.stderr.write('候选版本数据预检失败\n');
    process.exitCode = 1;
  }
}
