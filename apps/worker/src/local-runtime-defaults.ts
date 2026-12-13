import {existsSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
// The user-level hermes entry may be a shell wrapper rather than a symlink.
// Use the fixed official checkout layout when present; never parse shell scripts
// or search a task's PATH. Explicit host configuration always wins.
export function configureLocalRuntime(env:NodeJS.ProcessEnv=process.env,home=homedir(),exists=existsSync){
 if(env.RELAY_HERMES_BIN)return;
 const root=join(home,'.hermes/hermes-agent');
 const entry=join(root,'.hermes/bin/hermes');
 if(exists(entry)&&exists(join(root,'venv/bin/python3')))env.RELAY_HERMES_BIN=entry;
}
