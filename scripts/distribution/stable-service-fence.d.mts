import type {StableServiceLease} from '../stable-service-lease.mjs';
export const stableServiceFenceFailure:string;
export const stableServiceFenceRetirementUnavailable:string;
export class StableServiceFenceRetirementUnsupportedError extends Error {
  readonly code:'ERR_STABLE_SERVICE_FENCE_RETIREMENT_UNSUPPORTED';
  constructor();
}
export type StableServiceFencePurpose='source-data'|'target-prior-data'|'candidate-data'|'target-lifecycle';
export type StableServiceFenceSpec={operationId:string;projectRoot:string;protectedRoot:string}&(
  {targetRoot:string;purpose:StableServiceFencePurpose}|{targetRoot:null;purpose:'source-data'}
);
export type StableServiceFenceRootIdentity={dev:string;ino:string;birthtime:string;uid:number;mode:number};
export type StableServiceFenceReceipt=StableServiceFenceSpec&{format:'tongzhou-stable-service-fence';schemaVersion:1;fenceId:string;sourceLeaseId:string;sourceLeaseHash:string;selectorHash:string|null;ownerPid:number;ownerUid:number;createdAt:string;directoryDev:string;directoryIno:string;directoryBirthtime:string;protectedRootIdentity:StableServiceFenceRootIdentity;metadataRootIdentity:StableServiceFenceRootIdentity};
export type StableServiceFenceHolder={format:'tongzhou-stable-service-fence-holder';schemaVersion:1;fenceId:string;operationId:string;receiptHash:string;leaseId:string;leaseHash:string;ownerPid:number;ownerUid:number;createdAt:string};
export type StableServiceFenceDescriptor={receipt:StableServiceFenceReceipt;receiptHash:string;holder:StableServiceFenceHolder|null;holderHash:string|null};
declare const brand:unique symbol;
export interface StableServiceFenceCapability {readonly [brand]:never;}
export type StableServiceFenceHandle={state:'held';capability:StableServiceFenceCapability;descriptor:StableServiceFenceDescriptor};
export type StableServiceFenceRelease={state:'released';descriptor:StableServiceFenceDescriptor;retirementDirectory:string;releaseHash:string};
export type StableServiceFenceInspection={state:'absent'|'occupied'|'unknown'}|{state:'present';descriptor:StableServiceFenceDescriptor;ownerState:'present'|'exited'|'unknown'}|{state:'release-pending';descriptor:StableServiceFenceDescriptor;retirementDirectory:string;releaseHash:string;ownerPid:number}|StableServiceFenceRelease;
export function createStableServiceFence(spec:StableServiceFenceSpec,sourceLease:StableServiceLease):Promise<StableServiceFenceHandle>;
export function inspectStableServiceFence(spec:StableServiceFenceSpec,expectedDescriptor?:StableServiceFenceDescriptor):Promise<StableServiceFenceInspection>;
export function recoverStableServiceFence(spec:StableServiceFenceSpec,expectedDescriptor:StableServiceFenceDescriptor,sourceLease:StableServiceLease):Promise<StableServiceFenceHandle|StableServiceFenceRelease>;
export function assertFenceOwned(capability:StableServiceFenceCapability,spec:StableServiceFenceSpec):Promise<Readonly<StableServiceFenceSpec>>;
/** Currently unsupported: rejects before any filesystem mutation, keeps the
 * fence/reservation, and consumes this capability's single release attempt.
 * Callers must stop adoption/activation; the error must never count as cleanup. */
export function releaseStableServiceFence(capability:StableServiceFenceCapability,spec:StableServiceFenceSpec):Promise<never>;
