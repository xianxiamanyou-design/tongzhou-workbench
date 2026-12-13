import type {StableSelection} from './resolve-stable-service.mjs';
export const stableServiceLeaseFailure:string;
/** Accepts only this module's actual live launch lease, never a JSON receipt. */
export function assertStableServiceLaunchLease(root:string,lease:StableServiceLease):Promise<void>;
/** Actual acquire(adopt/switch), exact operation/root, held state and disk only.
 * A successful check is not a transferable offline or execution permission. */
export function assertStableServiceMaintenanceLease(root:string,lease:StableServiceLease,expectedOperationId:string):Promise<void>;
/** Internal callback scope; release/updates and reentry fail while it is active.
 * The supplied checker expires with this callback and cannot mint a permit. */
export function withStableServiceMaintenanceLease<T>(root:string,lease:StableServiceLease,expectedOperationId:string,action:(assertOwned:()=>Promise<void>)=>Promise<T>):Promise<T>;
export function stableServiceEnvironment(selection:Pick<StableSelection,'sourceDirectory'|'dataDirectory'>,runtime:string,inherited?:NodeJS.ProcessEnv,account?:{homedir:string;username:string}):NodeJS.ProcessEnv;
export interface StableServiceLeaseRecord {format:'tongzhou-stable-service-lease';schemaVersion:1;leaseId:string;operationId:string;purpose:'launch'|'adopt'|'switch';projectRoot:string;ownerPid:number;ownerUid:number;phase:'held'|'child-registered'|'running'|'child-exited';childPid:number|null;selectionHash:string|null;dataDirectory:string|null;createdAt:string;}
export type StableServiceLeaseInspection={state:'none'}|{state:'unknown';reason:'recovery-in-progress'}|{state:'unknown';leaseHash:string;reason:'unrecognized-record'}|{state:'held'|'unknown';leaseHash:string;lease:StableServiceLeaseRecord;ownerState:'present'|'exited'|'unknown';childState:'present'|'exited'|'unknown'|'absent'};
declare const stableServiceLeaseBrand:unique symbol;
export interface StableServiceLease {readonly [stableServiceLeaseBrand]:never;readonly lease:StableServiceLeaseRecord;readonly leaseHash:string;assertOwned():Promise<unknown>;registerChild(pid:number,selection:StableSelection):Promise<void>;running():Promise<void>;childExited():Promise<void>;release():Promise<void>;}
export function acquireStableServiceLease(root:string,options:{purpose:'launch'|'adopt'|'switch';operationId?:string},permissionAudit?:(path:string,privatePath:boolean)=>Promise<void>):Promise<StableServiceLease>;
export function inspectStableServiceLease(root:string):Promise<StableServiceLeaseInspection>;
export function recoverStableServiceLease(root:string,leaseId:string,expectedLeaseHash:string):Promise<{state:'released';leaseId:string}>;
/** Explicit exact-CAS adoption handoff from a proven dead held/no-child owner.
 * Returns a new actual branded lease under the same job; no unlink/reacquire.
 * Interrupted publication or cleanup remains unknown and is never replayed. */
export function recoverStableServiceMaintenanceLease(root:string,options:{leaseId:string;expectedLeaseHash:string;operationId:string}):Promise<StableServiceLease>;
export function startStableService(root:string):Promise<number>;
