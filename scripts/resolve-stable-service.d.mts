/** The new selector is visible, but durable completion is unproven. Callers
 * must inspect current/job state; neither republish nor fallback automatically. */
export class StableServicePublicationUncertainError extends Error {
  readonly code:'ERR_STABLE_SERVICE_PUBLICATION_UNCERTAIN';
  readonly committed:true;
  constructor();
}
export type StableSelection = {
  stable: boolean; projectDirectory: string; sourceDirectory: string; dataDirectory: string;
  sourceRef?: string; sourceHash?: string;
  minLaunchProtocol?:'lease-v1';
  previousMetadataPath?: string;
};
export type StableServicePreview=StableSelection&{state:'preview';launchAuthorized:false};
export type StableServicePublication={
  operationId:string;sourceDirectory:string;sourceRef:string;dataDirectory:string;expectedMetadataHash:string;
  /** If present, both strict SHA-256 values must match the freshly read graph.
   * Publication also rechecks the exact graph again before the selector CAS. */
  expectedSourceHash?:string;expectedDependencyHash?:string;
  priorSourcePermit?:MacSourceQuiescencePermit;
};
export type StableServiceResolver = {
  inspectStableServiceSource(root: string, source: string): Promise<{ files: unknown[]; sourceHash: string; dependencies: unknown }>;
  resolveStableService(root: string): Promise<StableSelection>;
  previewStableService(root:string):Promise<StableServicePreview>;
  resolveLeasedStableService(root:string,lease:StableServiceLease):Promise<StableSelection>;
  inspectStableServicePredecessor(root:string,expectedMetadataHash?:string,operationId?:string):Promise<StableServicePredecessor>;
  createStableService(root: string, source: string, commit: string): Promise<StableSelection>;
  switchStableService(root: string, source: string, commit: string, data: string, expectedMetadataHash: string): Promise<StableSelection>;
  /** Internal only. Keeps caller's lease; all existing offline/handoff/CAS checks remain. */
  publishStableServiceUnderLease(root:string,request:StableServicePublication,lease:StableServiceLease):Promise<StableSelection>;
};
export type StableServicePredecessor={projectRoot:string;sourceDirectory:string;dataDirectory:string;selectorHash:string;sourceHash:string;sourceRef:string;dependencyHash:string};
export function createStableServiceResolver(assertPathPermissions?: (path: string, privatePath: boolean) => Promise<void>): StableServiceResolver;
export const inspectStableServiceSource: StableServiceResolver['inspectStableServiceSource'];
export const resolveStableService: StableServiceResolver['resolveStableService'];
export const previewStableService:StableServiceResolver['previewStableService'];
export const resolveLeasedStableService:StableServiceResolver['resolveLeasedStableService'];
export const inspectStableServicePredecessor: StableServiceResolver['inspectStableServicePredecessor'];
export const createStableService: StableServiceResolver['createStableService'];
export const switchStableService: StableServiceResolver['switchStableService'];
export const publishStableServiceUnderLease:StableServiceResolver['publishStableServiceUnderLease'];
import type {StableServiceLease} from './stable-service-lease.mjs';
import type {MacSourceQuiescencePermit} from './distribution/mac-process-quiescence.mjs';
