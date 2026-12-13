import type {WindowsFileIdentity,WindowsParentIdentity,WindowsPreservationRequest,WindowsPreservationResult} from '../../../packages/local-files/src/windows-preservation.mjs';
export interface WindowsConfigurationGoal {
 operationId:string;
 scope:{clientId:string;target:string;entryName:string};
 parentPath:string;expectedParent:WindowsParentIdentity;basename:string;
 before:WindowsFileIdentity|null;
 after:{sha256:string;bytes:number}|null;
}
export interface WindowsConfigurationOutcome {
 operationId:string;goalSha256:string;state:'not-started'|'applied'|'conflict'|'target-changed'|'unknown'|'recovered';terminal:boolean;
 dispatchValidated:false;durability:'file-flushed-directory-durability-unverified';recoveryOperationId?:string;
}
export class WindowsConfigurationOperationError extends Error {
 constructor(reason:string,operationId?:string,unknown?:boolean);
 diagnosticCode:'TZ_CONFIG_PRESERVATION_UNKNOWN'|'TZ_CONFIG_PRESERVATION_UNAVAILABLE';reason:string;operationId?:string;unknown:boolean;
}
/** Internal local authority only. A protocol simulation is not native evidence. */
export function createWindowsConfigurationOperations(options:{journalRoot:string;checkPrivateStorage:(path:string,directory:boolean)=>void|Promise<void>;client:{execute:(request:WindowsPreservationRequest)=>Promise<WindowsPreservationResult>}}):Promise<Readonly<{
 prepare:(goal:WindowsConfigurationGoal)=>Promise<Readonly<{operationId:string;goalSha256:string}>>;
 apply:(operationId:string,content:string|null)=>Promise<WindowsConfigurationOutcome>;
 inspect:(operationId:string)=>Promise<WindowsConfigurationOutcome>;
 recover:(operationId:string,recoveryOperationId:string)=>Promise<WindowsConfigurationOutcome>;
 describe:(operationId:string)=>Promise<Readonly<{goal:WindowsConfigurationGoal;goalSha256:string}>>;
}>>;
