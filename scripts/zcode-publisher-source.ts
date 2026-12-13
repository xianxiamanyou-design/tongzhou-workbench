/** Local owner entry only. Web callers cannot select a publisher artifact. */
import { parseArgs } from 'node:util';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cleanupZCodePublisherSource, inspectZCodePublisherSource, registerZCodePublisherSource,
  ZCodePublisherError } from '../apps/worker/src/zcode-publisher.js';

export function parseZCodePublisherSourceArguments(args: string[]) {
  const { positionals, values } = parseArgs({ args, strict: true, allowPositionals: true,
    options: { 'data-root': { type: 'string' }, image: { type: 'string' } } });
  const action = positionals[0], dataRoot = values['data-root'];
  if (positionals.length !== 1 || !['register', 'status', 'cleanup'].includes(action) ||
      !dataRoot || !isAbsolute(dataRoot) || resolve(dataRoot) !== dataRoot ||
      (action === 'register' ? !values.image || !isAbsolute(values.image) || resolve(values.image) !== values.image : values.image !== undefined))
    throw Error('用法：zcode-publisher-source register --data-root <准确本机数据目录> --image <CN镜像绝对路径>；status／cleanup只接受 --data-root');
  return { action, dataRoot, image: values.image };
}
async function main() {
  try {
    const args = parseZCodePublisherSourceArguments(process.argv.slice(2));
    const result = args.action === 'register' ? await registerZCodePublisherSource(args.dataRoot, args.image!)
      : args.action === 'status' ? await inspectZCodePublisherSource(args.dataRoot) : await cleanupZCodePublisherSource(args.dataRoot);
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stderr.write(JSON.stringify({ state: 'blocked', code: error instanceof ZCodePublisherError ? error.code : 'local-source-unavailable',
      detail: error instanceof ZCodePublisherError ? error.message : '本机来源参数、文件或检查记录不可用；未启动 Host、Agent 或模型' }) + '\n');
    process.exitCode = 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
