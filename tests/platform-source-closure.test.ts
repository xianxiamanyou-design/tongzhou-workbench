import {expect,it} from 'vitest';
import {lstat} from 'node:fs/promises';
import {posix,resolve} from 'node:path';
import ts from 'typescript';
import {snapshotPlatformSource} from '../scripts/distribution/package.js';
import {sha256} from '../scripts/distribution/manifest.mjs';

it('the actual public source snapshot includes relative modules and existing MJS type declarations without copying private build inputs',async()=>{
  const snapshot=await snapshotPlatformSource(resolve('.'));
  const paths=new Set(snapshot.entries.map(row=>row.path.slice('source/'.length))),missing=new Set<string>();
  for(const path of ['scripts/distribution/control.mjs','scripts/distribution/stable-service-adoption.mjs',
    'scripts/distribution/stable-service-adoption.d.mts','scripts/resolve-stable-service.mjs','scripts/resolve-stable-service.d.mts',
    'scripts/stable-service-lease.mjs','scripts/stable-service-lease.d.mts',
    'scripts/distribution/stable-service-fence.mjs','scripts/distribution/stable-service-fence.d.mts',
    'scripts/distribution/mac-process-quiescence.mjs','scripts/distribution/mac-process-quiescence.d.mts','scripts/distribution/mac/process-quiescence.c',
    'scripts/distribution/mac/process-quiescence-helper.bin','scripts/distribution/mac/zcode-rescue-registration.bin',
    'packages/local-files/src/preserve-file.mjs','packages/local-files/src/preserve-file.d.mts',
    'packages/local-files/src/windows-preservation.mjs','packages/local-files/src/windows-preservation.d.mts',
    'packages/local-files/src/windows-powershell.mjs','packages/local-files/src/windows-powershell.d.mts',
    'packages/local-files/src/windows-private-storage.mjs','packages/local-files/src/windows-private-storage.d.mts',
    'scripts/distribution/mac/preserve-file.c','scripts/distribution/mac/preserve-file.bin',
    'scripts/distribution/windows/file-preservation.cs','scripts/distribution/windows/file-preservation.ps1',
    'scripts/build-zcode-host.ts','scripts/distribution/zcode-host-rebuild.ts','scripts/distribution/zcode-host-inputs.json'])expect(paths.has(path),path).toBe(true);
  expect([...paths].some(path=>path.startsWith('.local/')||path.includes('/isolated-profile/'))).toBe(false);
  const binaries=snapshot.entries.filter(row=>row.path.endsWith('.bin'));
  const pins=new Map([
    ['source/scripts/distribution/mac/process-quiescence-helper.bin','0dad65a80c400875df08c14aa27b4fc4899521315d7b75b0bdf5d495a765efbe'],
    ['source/scripts/distribution/mac/zcode-rescue-registration.bin','6a2533f5ae7ac5cf0bc09789e192c66ff31b57c107d8b89b50b827cef1a5b209'],
    ['source/scripts/distribution/mac/preserve-file.bin','b668c85186260d48f8427f2100056aa2d4ee4b83cc5ed330a7013f065116fc3d']
  ]);
  expect(binaries).toHaveLength(pins.size);for(const entry of binaries){expect(entry.mode).toBe(0o755);expect(sha256(entry.bytes),entry.path).toBe(pins.get(entry.path));}
  for(const row of snapshot.entries) {
    const path=row.path.slice('source/'.length);
    if(!/\.(?:ts|tsx|mts|js|mjs)$/.test(path))continue;
    const source=ts.createSourceFile(path,row.bytes.toString('utf8'),ts.ScriptTarget.Latest,true);
    const imports=new Set<string>();
    const visit=(node:ts.Node)=>{
      if((ts.isImportDeclaration(node)||ts.isExportDeclaration(node))&&node.moduleSpecifier&&ts.isStringLiteral(node.moduleSpecifier))imports.add(node.moduleSpecifier.text);
      if(ts.isCallExpression(node)&&node.expression.kind===ts.SyntaxKind.ImportKeyword&&node.arguments.length===1&&ts.isStringLiteral(node.arguments[0]))imports.add(node.arguments[0].text);
      if(ts.isImportTypeNode(node)&&ts.isLiteralTypeNode(node.argument)&&ts.isStringLiteral(node.argument.literal))imports.add(node.argument.literal.text);
      ts.forEachChild(node,visit);
    };visit(source);
    for(const specifier of imports) {
      if(!specifier.startsWith('.'))continue;
      const raw=posix.normalize(posix.join(posix.dirname(path),specifier));
      const candidates=[raw,...(raw.endsWith('.js')?[raw.slice(0,-3)+'.ts',raw.slice(0,-3)+'.tsx']:[]),
        ...(!posix.extname(raw)?['.ts','.tsx','.mjs','.js','/index.ts','/index.js'].map(ext=>raw+ext):[])];
      if(!candidates.some(candidate=>paths.has(candidate)))missing.add(`${path} -> ${specifier}`);
      if(raw.endsWith('.mjs')) {
        const declaration=raw.slice(0,-4)+'.d.mts';
        try {await lstat(resolve(declaration));if(!paths.has(declaration))missing.add(`${path} -> existing declaration ${declaration}`);}
        catch(error:any){if(error.code!=='ENOENT')throw error;}
      }
    }
  }
  expect([...missing].sort()).toEqual([]);
},30000);
