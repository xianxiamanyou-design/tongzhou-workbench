import {it,expect} from 'vitest';
import {configureLocalRuntime} from '../apps/worker/src/local-runtime-defaults.js';
import {join} from 'node:path';
it('finds the fixed Hermes checkout instead of a wrapper; respects explicit configuration',()=>{
 const env:NodeJS.ProcessEnv={};
 const entry=join('/test','.hermes/hermes-agent/.hermes/bin/hermes');
 configureLocalRuntime(env,'/test',p=>[entry,join('/test','.hermes/hermes-agent/venv/bin/python3')].includes(String(p)));
 expect(env.RELAY_HERMES_BIN).toBe(entry);
 configureLocalRuntime(env,'/other',()=>true);expect(env.RELAY_HERMES_BIN).toBe(entry);
 const missing:NodeJS.ProcessEnv={};configureLocalRuntime(missing,'/test',()=>false);expect(missing).toEqual({});
});
