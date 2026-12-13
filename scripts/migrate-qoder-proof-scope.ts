// One-time host maintenance. Does not rewrite real runs or authorize model calls.
import {readFile,writeFile,open,unlink} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {resolve} from 'node:path';
import {qoderSecuritySources,qoderProofBinding,validateQoderProof} from '../apps/worker/src/qoder-proof.js';
import {qoderBinaryHash} from '../apps/worker/src/qoder-process.js';
import {qoderVerificationFingerprint} from '../apps/worker/src/qoder-policy.js';
import {Engine} from '../apps/server/src/engine.js';
import {Auth} from '../apps/server/src/auth.js';
import {Collab} from '../apps/server/src/collab.js';
import {Connections} from '../apps/server/src/connections.js';
import {QoderAcceptance} from '../apps/server/src/qoder-acceptance.js';
const root=resolve('.local'),hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const lock=await open(root+'/server.lock','wx',0o600);await lock.writeFile(JSON.stringify({pid:process.pid}));await lock.close();
let engine:Engine|undefined;
try {
 const archive=root+'/backups/native-connections-20260929-1546/source-after.tgz';
 const hashes:Record<string,string>={};
 for(const path of qoderSecuritySources.filter(p=>p!=='apps/worker/src/qoder-proof.ts')){
  const old=execFileSync('tar',['-xOf',archive,path]);const current=await readFile(path);
  if(hash(old)!==hash(current))throw Error('Execution source changed: '+path);
  hashes[path]=hash(current);
 }
 const db=new DatabaseSync(root+'/backups/usage-routing-20260929/data/workbench.sqlite',{readOnly:true});
 const report=JSON.parse((db.prepare("SELECT body FROM objects WHERE id='qoder-cn' AND kind='product_inspection'").get() as any).body);db.close();
 const proof=JSON.parse(await readFile(root+'/proofs/qoder-offline-policy.json','utf8'));
 const evidence=validateQoderProof(proof,await qoderProofBinding(qoderBinaryHash));
 if(!evidence||report.binaryFingerprint!==qoderBinaryHash)throw Error('Fresh offline evidence missing');
 engine=new Engine(root);
 if(engine.store.all<any>('run').some(r=>['queued','running','waiting_approval','stopping','unknown'].includes(r.state)))throw Error('Active runs');
 const suite=engine.store.get<any>('qoder_acceptance','eac85ae8-19e4-4be2-8e2a-161d2940d9de');
 if(!suite.releasedAt||suite.fingerprint!==qoderVerificationFingerprint(report))throw Error('Released evidence mismatch');
 const count=engine.store.all('run').length;
 await writeFile(root+'/proofs/qoder-proof-compatibility.json',JSON.stringify({kind:'audited-scope-only',
  currentDigest:evidence.digest,previousDigest:report.isolation.evidence.digest,binaryFingerprint:qoderBinaryHash,
  criticalSourcesUnchanged:true,realModelCalls:0,hashes,archiveHash:hash(await readFile(archive)),
  suiteId:suite.id,createdAt:new Date().toISOString(),note:'Scope-only migration; original real runs and source outputs unchanged; fresh offline checks are not new real acceptance.'}),{flag:'wx',mode:0o600});
 const connections=new Connections(engine,new Collab(engine,new Auth(engine.store)));
 await connections.check(suite.connectionId,'local-owner');
 const acceptance=new QoderAcceptance(connections);const status=acceptance.status('local-owner');
 if(!status.canRelease)throw Error('Current safety or historical acceptance failed');
 const released=acceptance.release('local-owner');
 if(engine.store.all('run').length!==count)throw Error('Unexpected run');
 console.log(JSON.stringify({releaseState:released.releaseState,steps:released.steps.map(s=>({step:s.step,passed:s.passed})),newModelRuns:0}));
}finally{await engine?.shutdown();await unlink(root+'/server.lock');}
