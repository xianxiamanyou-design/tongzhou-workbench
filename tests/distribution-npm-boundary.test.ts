import { afterEach, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { releaseTargets, verifyPinnedNpm, type ReleaseTarget } from '../scripts/distribution/manifest.mjs';

const temporary: string[] = [];
let activeChildren=0;
afterEach(async () => {
  if(activeChildren) return; // Retain an unobserved subprocess's exact fixture.
  for (const root of temporary.splice(0)) await rm(root, {recursive:true,force:true});
});
const supported = releaseTargets.includes(`${process.platform}-${process.arch}` as ReleaseTarget);

// Runs the authenticated npm itself, offline, against tiny synthetic packages.
// A fixture-only read audit detects ancestor access; npm's implementation is not
// mocked or patched. No real preparation, Agent, download or user config is used.
it.runIf(supported)('pinned npm confines ci and nested build scripts to the selected source despite hostile or broken ancestor workspaces', async () => {
  expect(process.versions.node).toBe('24.16.0');
  const npm = await verifyPinnedNpm(process.execPath, `${process.platform}-${process.arch}` as ReleaseTarget);
  const parent = resolve('.local/validation-c44-20261015/npm-boundary');
  await mkdir(parent, {recursive:true,mode:0o700});
  const build = JSON.parse(await readFile(resolve('package.json'),'utf8')).scripts.build as string;
  expect(build).toBe('npm --prefix . run agent:client:check && npm --prefix . run typecheck && vite build --config apps/web/vite.config.ts');
  const nested = build.replace(/ && vite build .*$/, '');
  for (const malformed of [false, true]) {
    const root = await realpath(await mkdtemp(join(parent, malformed ? '损坏祖先 ' : '恶意祖先 '))); temporary.push(root);
    const source = join(root,'选定目录 中文','candidate-source','source');
    await mkdir(source,{recursive:true,mode:0o700});
    await writeFile(join(root,'package.json'),malformed ? '{ NOT_VALID_JSON' : JSON.stringify({
      name:'synthetic-ancestor',version:'1.0.0',private:true,
      workspaces:['选定目录 中文/*/source','unrelated/*'],
      scripts:{build:'node MUST_NEVER_RUN_ANCESTOR_BUILD.cjs'},
    }));
    await writeFile(join(root,'.npmrc'),'registry=https://SYNTHETIC_ANCESTOR_MUST_NOT_BE_READ.invalid\n');
    const userconfig=join(root,'empty-user-config'), globalconfig=join(root,'empty-global-config'), audit=join(root,'reads.txt');
    await Promise.all([writeFile(userconfig,''),writeFile(globalconfig,''),writeFile(audit,'')]);
    const preload=join(root,'audit.cjs');
    await writeFile(preload, `const fs=require('node:fs'),fsp=require('node:fs/promises'),path=require('node:path'),url=require('node:url');
const root=process.env.TZ_NPM_TEST_ROOT,source=process.env.TZ_NPM_TEST_SOURCE,audit=process.env.TZ_NPM_TEST_AUDIT;
const allowed=new Set([process.env.npm_config_userconfig,process.env.npm_config_globalconfig]);
const original=fsp.readFile.bind(fsp);
fsp.readFile=async function(file,...args){
 const p=path.resolve(file instanceof URL?url.fileURLToPath(file):Buffer.isBuffer(file)?file.toString():String(file));
 if(p.startsWith(root+path.sep)&&!p.startsWith(source+path.sep)&&!allowed.has(p)){
  fs.appendFileSync(audit,p+'\\n');throw Object.assign(new Error('SYNTHETIC_ANCESTOR_READ_REJECTED'),{code:'EACCES'});
 }
 return original(file,...args);
};\n`);
    const pkg={name:'synthetic-selected-source',version:'1.0.0',private:true,workspaces:['apps/*','packages/*'],scripts:{
      build:nested,'agent:client:check':'node stage.cjs first','typecheck':'node stage.cjs second',
    }};
    await writeFile(join(source,'package.json'),JSON.stringify(pkg));
    await writeFile(join(source,'package-lock.json'),JSON.stringify({name:pkg.name,version:pkg.version,lockfileVersion:3,requires:true,packages:{'':{name:pkg.name,version:pkg.version,workspaces:pkg.workspaces}}}));
    await writeFile(join(source,'stage.cjs'),`const fs=require('node:fs');if(process.cwd()!==process.env.TZ_NPM_TEST_SOURCE)process.exit(4);fs.appendFileSync('completed.txt',process.argv[2]+'\\n');\n`);
    const env: NodeJS.ProcessEnv={
      PATH:dirname(process.execPath)+(process.platform==='win32'?';'+join(process.env.SystemRoot ?? 'C:\\Windows','System32'):':/usr/bin:/bin'),
      HOME:join(root,'isolated-home'),USERPROFILE:join(root,'isolated-home'),
      ...(process.platform==='win32'?{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR}:{}),
      npm_config_userconfig:userconfig,npm_config_globalconfig:globalconfig,npm_config_cache:join(root,'cache'),
      npm_config_registry:'https://registry.npmjs.org',npm_config_ignore_scripts:'true',npm_config_offline:'true',
      npm_config_update_notifier:'false',npm_config_audit:'false',npm_config_fund:'false',
      NODE_OPTIONS:`--require=${JSON.stringify(preload)}`,
      TZ_NPM_TEST_ROOT:root,TZ_NPM_TEST_SOURCE:source,TZ_NPM_TEST_AUDIT:audit,
    };
    const run = async (args: string[]) => {
      const child=spawn(process.execPath,[npm,...args],{cwd:source,env,shell:false,stdio:['ignore','pipe','pipe']});
      activeChildren++;
      let output=''; child.stdout.on('data',chunk=>{output+=chunk;}); child.stderr.on('data',chunk=>{output+=chunk;});
      const code=await new Promise<number|null>((done,reject)=>{child.once('error',reject);child.once('close',code=>{activeChildren--;done(code);});});
      expect(code,output).toBe(0);
    };
    // Positive control: cwd alone really does attempt the forbidden ancestor
    // read in this exact npm. The fixture audit blocks it before any contents.
    await run(['config','get','prefix']);
    expect((await readFile(audit,'utf8')).split('\n')).toContain(join(root,'package.json'));
    await writeFile(audit,'');
    await run(['--prefix',source,'ci','--ignore-scripts','--include=dev','--include=optional','--offline','--no-audit','--no-fund','--loglevel=http','--color=false']);
    await run(['--prefix',source,'run','build']);
    expect(await readFile(join(source,'completed.txt'),'utf8')).toBe('first\nsecond\n');
    expect(await readFile(audit,'utf8')).toBe('');
    expect(resolve(source).endsWith(`${sep}source`)).toBe(true);
  }
}, 30000);
