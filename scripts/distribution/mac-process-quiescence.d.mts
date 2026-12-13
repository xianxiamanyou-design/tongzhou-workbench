import type {StableServiceLease} from '../stable-service-lease.mjs';
import type {StableServiceFenceCapability,StableServiceFenceSpec} from './stable-service-fence.mjs';
export interface MacProcessQuiescenceBoundary {readonly kind:'mac-process-quiescence-boundary'}
export interface MacProcessQuiescenceSummary {
  state:'blocked'|'unknown'|'permit';reason:string;
  counts:{observed:number;protected:number;ambiguous:number};
  scope:'reviewed-fixed-node-macos-launchers-only';limitation:string;observerPid?:number|null;
}
export interface MacProcessObservationExpectation {ownerUid:number;observerPid:number;checkerPid:number;rootCount:number;runtimeCount:number}
export function captureMacProcessQuiescenceBoundary(options:{protectedRoots:string[];runtimes:string[]}):Promise<MacProcessQuiescenceBoundary>;
/** Pure classification only. This result is not an authorization. */
export function classifyMacProcessQuiescenceEvidence(evidence:unknown,expected:MacProcessObservationExpectation):MacProcessQuiescenceSummary;
export function observeMacProcessQuiescence(boundary:MacProcessQuiescenceBoundary,helper:{helperPath:string;helperSha256:string}):Promise<MacProcessQuiescenceSummary>;
export type MacProcessQuiescenceHelper={helperPath:string;helperSha256:string};
declare const macSourceQuiescenceBrand:unique symbol;
/** Live in-process authority only; no saved observation/receipt is this permit. */
export interface MacSourceQuiescencePermit {readonly [macSourceQuiescenceBrand]:never;}
export class MacSourceQuiescenceError extends Error {readonly code:'ERR_MAC_SOURCE_QUIESCENCE';readonly reason:string;}
/** Must precede a new source-only fence. Existing/recovered fences are refused. */
export function prepareMacSourceQuiescence(options:{projectRoot:string;sourceDataRoot:string;operationId:string;lease:StableServiceLease;protectedRoots:string[];runtimes:string[];helper?:MacProcessQuiescenceHelper}):Promise<MacProcessQuiescenceBoundary>;
export function issueMacSourceQuiescencePermit(options:{boundary:MacProcessQuiescenceBoundary;fenceCapability:StableServiceFenceCapability;fenceSpec:StableServiceFenceSpec;lease:StableServiceLease;helper?:MacProcessQuiescenceHelper}):Promise<MacSourceQuiescencePermit>;
/** Explicit rescue only: actual recovered source-only fence/current adopt lease,
 * unchanged old selector and a new fixed-helper observation. No saved boundary
 * is accepted. One capability permits one issue attempt, including failures.
 * This is a new live full permit; it never resumes an interrupted migration. */
export function recoverMacSourceQuiescencePermit(options:{projectRoot:string;sourceDataRoot:string;operationId:string;lease:StableServiceLease;protectedRoots:string[];runtimes:string[];fenceCapability:StableServiceFenceCapability;fenceSpec:StableServiceFenceSpec;helper?:MacProcessQuiescenceHelper}):Promise<MacSourceQuiescencePermit>;
/** The caller retains the same maintenance lease across its operation and calls
 * this before AND after each protected read/copy/publication. GUI supervisor
 * ancestors are not ignored; an ambiguous observation always rejects. */
export function assertMacSourceQuiescencePermit(permit:MacSourceQuiescencePermit,expected:{projectRoot:string;sourceDataRoot:string;operationId:string;lease:StableServiceLease}):Promise<void>;
