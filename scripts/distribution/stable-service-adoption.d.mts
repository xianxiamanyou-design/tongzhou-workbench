import type {StableServicePredecessor} from '../resolve-stable-service.mjs';
export const stableServiceAdoptionBlockedReason:string;
export type StableServiceAdoptionPlan=StableServicePredecessor&{state:'preview';executionReady:false;blockedReason:string;legacyProjectRoot:string;targetRoot:string;expectedSelectorHash:string;expectedTargetActivationId:string|null;targetCurrentVersion?:string};
export function planStableServiceAdoption(root:string,projectRoot:string):Promise<StableServiceAdoptionPlan>;
export type AdoptionPhase='intent'|'source-guarded'|'target-backed-up'|'source-backed-up'|'restored'|'continuity-checked'|'verified'|'target-committed'|'complete'|'failed'|'cancelled';
export type StableServiceAdoptionIntent=StableServicePredecessor&{
  format:'tongzhou-stable-service-adoption';schemaVersion:1;operationId:string;phase:AdoptionPhase;targetRoot:string;
  sourceMachineBindingHash:string;targetMachineBindingHash:string;ownerUid:number;expectedTargetActivationId:string|null;expectedTargetPointerHash:string|null;
  releaseId:string;candidateSourceHash:string;candidatePreparedHash:string|null;candidateRuntimeHash:string|null;
  activationId:string;sourceBackupId:string|null;targetBackupId:string|null;failedPhase:AdoptionPhase|null;createdAt:string;updatedAt:string;
  sourceBackupManifestHash?:string|null;targetBackupManifestHash?:string|null;
};
export type AdoptionOperation={state:'none'}|{state:AdoptionPhase;operationId:string;intentHash:string;intent:StableServiceAdoptionIntent};
export type AdoptionSession={readonly record:StableServiceAdoptionIntent;revalidate():Promise<void>;
  checkpoint(phase:AdoptionPhase,updates?:{sourceBackupId?:string;targetBackupId?:string;sourceBackupManifestHash?:string;targetBackupManifestHash?:string}):Promise<void>;
  complete():Promise<void>;failed():Promise<void>;close():Promise<void>};
export function assertStableServiceAdoptionReady(root:string):Promise<{state:'ready';operationId?:string}>;
export function inspectStableServiceAdoptionOperation(root:string):Promise<AdoptionOperation>;
export function beginStableServiceAdoption(request:{projectRoot:string;targetRoot:string;expectedSelectorHash:string;expectedTargetActivationId:string|null;
  candidate:{releaseId:string;sourceHash:string;preparedHash?:string;runtimeHash?:string}},machineBinding:(root:string)=>Promise<string|undefined>):Promise<AdoptionSession>;
export function recoverStableServiceAdoptionIntent(root:string,operationId:string,expectedIntentHash:string,decision:'cancel'|'finish',machineBinding:(root:string)=>Promise<string|undefined>,
  verifyCommitted:(record:StableServiceAdoptionIntent)=>Promise<void>,offline:(dataRoot:string)=>Promise<void>):Promise<{state:'finished'|'cancelled';operationId:string}>;
