import type { Readable } from 'node:stream';
import type { ActivationView, LifecycleStatus } from './lifecycle.js';
import type { ConnectResumeContext, NativeDeviceConnectFrame } from '../../packages/contracts/src/connection-onboarding.js';
import type { ReleaseTarget } from './manifest.mjs';
import type { verifyPinnedRuntime } from './manifest.mjs';
import type {AdoptionOperation, StableServiceAdoptionPlan} from './stable-service-adoption.mjs';
export interface LifecycleControlFrame {
  state: 'progress' | 'ready' | 'stopping' | 'stopped' | 'finished' | 'error';
  message: string;
  url?: string;
  current?: ActivationView;
  /** Initial setup secret belongs only to the current native setup window. */
  bootstrapToken?: string;
}
export interface ConnectControlErrorFrame {
  state: 'error';
  stage: 'preflight' | 'unverified';
  diagnosticCode: 'TZ_CONNECT_ARGUMENTS' | 'TZ_CONNECT_LOCAL' | 'TZ_CONNECT_CONTEXT' | 'TZ_CONNECT_JOIN' | 'TZ_CONNECT_REGISTRATION_PENDING' | 'TZ_CONNECT_STATUS';
  /** The device onboarding process emitted spawn; excludes lifecycle preflight. */
  childStarted: boolean;
  exitCode: 1;
  message: string;
  url?: never;
  current?: never;
  bootstrapToken?: never;
}
export class ConnectControlError extends Error {
  constructor(command: 'connect-join' | 'connect-status' | 'connect-finish', childStarted?: boolean, reason?: 'arguments' | 'local' | 'busy' | 'context');
  readonly frame: Readonly<ConnectControlErrorFrame>;
}
export type ControlFrame = LifecycleControlFrame | ConnectControlErrorFrame | (NativeDeviceConnectFrame & {url?:never;current?:never;bootstrapToken?:never});
/** Internal subprocess boundary; dependency diagnostics expose fixed messages only. */
export function runDistributionCommand(runtime:string,args:string[],cwd:string,env?:NodeJS.ProcessEnv,limit?:number,jsonError?:boolean,dependencyInstall?:boolean):Promise<string>;
export interface PrepareOptions {
  /** Synthetic offline test adapter; never selectable through the public CLI. */
  run?: (runtime: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, limit?: number) => Promise<string>;
  onFrame?: (frame: ControlFrame) => void;
  /** Explicit owner selection and both selectors from the read-only preview. */
  stableServiceAdoption?: {projectRoot:string;expectedSelectorHash:string;expectedTargetActivationId:string|null};
}
export function adoptionPlan(root:string,runtime:string,projectRoot:string):Promise<StableServiceAdoptionPlan>;
export function adoptionStatus(root:string,runtime:string):Promise<AdoptionOperation>;
export function recoverAdoption(root:string,runtime:string,request:{operationId:string;expectedIntentHash:string;decision:'cancel'|'finish'}):Promise<{state:'finished'|'cancelled';operationId:string}>;
export function chooseWorkspace(root:string,runtime:string):Promise<void>;
export function status(root: string, runtime: string): Promise<LifecycleStatus>;
export function activeTuple(root:string,runtime:string):Promise<ActivationView|null>;
export function connect(root:string,runtime:string,command:'connect-join'|'connect-status'|'connect-finish',options?:{ticket?:string;expectedContext?:ConnectResumeContext;onFrame?:(frame:NativeDeviceConnectFrame)=>void}):Promise<NativeDeviceConnectFrame>;
export function prepare(packageRoot: string, root: string, runtime: string, legacyData?: string, options?: PrepareOptions): Promise<{ state: 'finished'; message: string; current: ActivationView }>;
export function start(root: string, runtime: string, options?: {
  port?: number; input?: Readable; onFrame?: (frame: ControlFrame) => void;
  /** Repository tests only: the CLI never accepts server environment overrides. */
  serverEnvironment?: NodeJS.ProcessEnv;
}): Promise<void>;
/** Trusted internal native boundary binding; no CLI or environment selects it. */
export function createDistributionControl(bindings?: {
  target?: () => string;
  verifyRuntime?: typeof verifyPinnedRuntime;
  verifyNpm?: (runtime: string, target: ReleaseTarget) => Promise<string>;
}): {
  status: typeof status;
  activeTuple: typeof activeTuple;
  connect: typeof connect;
  chooseWorkspace: typeof chooseWorkspace;
  prepare: typeof prepare;
  start: typeof start;
  adoptionPlan: typeof adoptionPlan;
  adoptionStatus: typeof adoptionStatus;
  recoverAdoption: typeof recoverAdoption;
};
