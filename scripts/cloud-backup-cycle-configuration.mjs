/** Pure shared configuration validation. No files, credentials, network,
 * schedule installation or cycle-main import; safe for the prepare CLI. */
import {dirname,sep} from 'node:path';
import {absolute,need} from './cloud-backup-confirmation.mjs';
import {validateBackupPullConfiguration} from './cloud-backup-pull.mjs';
import {validateBackupReceiverConfiguration} from './cloud-backup-receiver.mjs';
import {validateSshBackupTransportConfiguration} from './cloud-backup-ssh-transport.mjs';
import {validateBackupCandidatePolicyConfiguration} from './cloud-backup-policy.mjs';

const FORMAT='tongzhou-backup-candidate-cycle-v1';
const hash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const keys=(x,names)=>x&&Object.getPrototypeOf(x)===Object.prototype&&Object.keys(x).length===names.length&&names.every(n=>Object.hasOwn(x,n));
const overlap=(a,b)=>a===b||a.startsWith(b+sep)||b.startsWith(a+sep);
export function validateBackupCycleConfiguration(raw){
  need(keys(raw,['format','stateRoot','pull','verification','confirmation','rotateConfirmedCopies','cleanupVerifiedWorkspace'])&&raw.format===FORMAT,'E_CYCLE_CONFIG');
  const c=structuredClone(raw),p=c.pull?.candidatePolicy,v=c.verification,h=c.confirmation;
  // Validate in place, retaining existing property order and configuration
  // hashes. A format-only upgrade must not silently rewrite saved attempts.
  validateBackupPullConfiguration(c.pull);validateBackupReceiverConfiguration(c.pull.receiver);
  validateSshBackupTransportConfiguration(c.pull.ssh);validateBackupCandidatePolicyConfiguration(p);
  need(c.pull.format==='tongzhou-encrypted-backup-pull-v2'&&c.pull.maxRunMs===3600000&&c.pull.maxItems===1&&p.role==='mac'&&c.pull.ssh.format==='tongzhou-backup-ssh-transport-v2'&&c.pull.receiver.format==='tongzhou-encrypted-backup-receiver-v2'&&c.pull.receiver.chunkBytes===262144,'E_CYCLE_PULL_CONFIG');
  const verificationKeys=['format','expectedDatabaseSchemaVersion','receivedRoot','workRoot','receiptsRoot','decryptionKeyFile','signingKeyFile','recipientSpkiSha256','signerSpkiSha256','maxBytes','minimumFreeBytes','python','extractor','node','restore','loader'];
  // Explicitly bind the actual supported source schema. Verification checks
  // both extracted and restored databases; never infer, relabel or fall back.
  need(keys(v,[...verificationKeys,...(Object.hasOwn(v??{},'maxRunMs')?['maxRunMs']:[])])&&v.format==='tongzhou-backup-local-verification-v1'&&(v.expectedDatabaseSchemaVersion===21||v.expectedDatabaseSchemaVersion===22||v.expectedDatabaseSchemaVersion===23)&&v.receivedRoot===p.copyRoot&&v.recipientSpkiSha256===p.recipientSpkiSha256&&v.signerSpkiSha256===p.signerSpkiSha256&&Number.isSafeInteger(v.maxBytes)&&v.maxBytes>=p.maxCipherBytes&&Number.isSafeInteger(v.minimumFreeBytes)&&v.minimumFreeBytes>=p.minimumFreeBytes,'E_CYCLE_VERIFY_CONFIG');
  if(Object.hasOwn(v,'maxRunMs'))need(Number.isSafeInteger(v.maxRunMs)&&v.maxRunMs>=60000&&v.maxRunMs<=3600000,'E_CYCLE_VERIFY_CONFIG');
  need(v.decryptionKeyFile!==v.signingKeyFile,'E_CONFIRM_SIGNER_SEPARATION');
  for(const name of ['python','extractor','node','restore','loader']){const pin=v[name];need(keys(pin,['path','sha256'])&&hash(pin.sha256),'E_CONFIRM_PIN');absolute(pin.path);}
  need(h?.format==='tongzhou-backup-signed-confirmation-https-v1'&&h.signerPublicKey===p.signerPublicKey&&h.signerSpkiSha256===p.signerSpkiSha256&&typeof c.rotateConfirmedCopies==='boolean'&&typeof c.cleanupVerifiedWorkspace==='boolean'&&(!c.rotateConfirmedCopies||p.deletionEnabled===true),'E_CYCLE_CONFIRM_CONFIG');
  need(keys(h,['format','baseUrl','acksRoot','signerPublicKey','signerSpkiSha256','timeoutMs',...(Object.hasOwn(h,'caFile')?['caFile','caSha256']:[])])&&Number.isSafeInteger(h.timeoutMs)&&h.timeoutMs>=1000&&h.timeoutMs<=30000,'E_CYCLE_CONFIRM_CONFIG');
  let origin;try{origin=new URL(h.baseUrl);}catch{need(false,'E_CYCLE_CONFIRM_CONFIG');}
  need(origin.protocol==='https:'&&!origin.username&&!origin.password&&!origin.search&&!origin.hash&&origin.pathname==='/'&&origin.origin===h.baseUrl,'E_CYCLE_CONFIRM_CONFIG');
  if(Object.hasOwn(h,'caFile')){absolute(h.caFile);need(hash(h.caSha256),'E_CYCLE_CONFIRM_CONFIG');}
  absolute(c.stateRoot);for(const path of [c.pull.stateDir,p.copyRoot,p.registryRoot,v.workRoot,v.receiptsRoot,h.acksRoot,dirname(absolute(v.decryptionKeyFile)),dirname(absolute(v.signingKeyFile))]){absolute(path);need(!overlap(c.stateRoot,path),'E_CYCLE_STATE_OVERLAP');}
  const ownedRoots=[c.pull.stateDir,p.copyRoot,p.registryRoot,v.workRoot,v.receiptsRoot,h.acksRoot];
  for(let i=0;i<ownedRoots.length;i++)for(let j=i+1;j<ownedRoots.length;j++)need(!overlap(ownedRoots[i],ownedRoots[j]),'E_CYCLE_WORK_OVERLAP');
  for(const keyRoot of [dirname(v.decryptionKeyFile),dirname(v.signingKeyFile)])for(const root of ownedRoots)need(!overlap(root,keyRoot),'E_CYCLE_KEY_OVERLAP');
  return c;
}
