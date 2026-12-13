import type {WindowsPreservationRequest,WindowsPreservationResult} from '../../../packages/local-files/src/windows-preservation.mjs';
import type {WindowsConfigurationOutcome} from './agent-config-windows.mjs';
export interface WindowsBackendBinding {configPath:string;journalRoot:string;target:string;clientId:string;entryName:string}
export interface ConfigurationSnapshot {text:string;exists:boolean;mode:number;parent:Record<string,string>}
export interface ConfigurationJournalHooks {
 assertParent:(parent:Record<string,string>)=>void|Promise<void>;
 saveJournal:(journal:Record<string,any>)=>void|Promise<void>;
 rememberOperation:(journal:Record<string,any>,operation:Record<string,any>)=>void|Promise<void>;
 rememberRecovery:(journal:Record<string,any>,operation:Record<string,any>,recovery:Record<string,any>)=>void|Promise<void>;
}
/** Runtime identity is checked with a private WeakMap, not these data fields. */
export interface WindowsConfigurationBackend {
 readonly kind:'windows';
 write:(before:ConfigurationSnapshot,text:string|null,journal:Record<string,any>,kind:'configure'|'rollback',hooks:ConfigurationJournalHooks)=>Promise<Record<string,any>>;
 inspect:(journal:Record<string,any>,hooks:ConfigurationJournalHooks)=>Promise<{receipt?:{state:WindowsConfigurationOutcome['state']};operation:Record<string,any>;recovery?:Record<string,any>}>;
 recover:(journal:Record<string,any>,decision:'rollback'|'repair',hooks:ConfigurationJournalHooks)=>Promise<Record<string,any>>;
}
export function createWindowsConfigurationBackend(options:{configPath:string;journalRoot:string;scope:{target:string;clientId:string;entryName:string};privacyCheck:(path:string,directory:boolean)=>void|Promise<void>;client:{execute:(request:WindowsPreservationRequest)=>Promise<WindowsPreservationResult>}}):WindowsConfigurationBackend;
export function assertWindowsConfigurationBackend(backend:unknown,binding:WindowsBackendBinding):asserts backend is WindowsConfigurationBackend;
export function createStandaloneWindowsConfigurationBackend(options:{configPath:string;journalRoot:string;scope:{target:string;clientId:string;entryName:string};privacyCheck:(path:string,directory:boolean,create?:boolean)=>void|Promise<void>;prepareComponents?:boolean}):Promise<WindowsConfigurationBackend>;
