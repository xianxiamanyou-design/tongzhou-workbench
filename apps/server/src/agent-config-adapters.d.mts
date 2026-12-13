import type {WindowsConfigurationBackend} from './agent-config-windows-backend.mjs';
export type ConfigurationAdapter = {id:string;label:string;format:string;path:string[];key:string[];env?:string;profileRequired?:boolean;platforms:string[];nativeExecution:boolean};
export const configurationAdapters: ConfigurationAdapter[];
export function editAgentConfiguration(text:string,adapter:ConfigurationAdapter,entryName:string,entry:unknown):{text:string;previous:unknown};
export function resolveAgentConfiguration(target:string,options?:{home?:string;env?:NodeJS.ProcessEnv;platform?:string;profilePath?:string}):{adapter:ConfigurationAdapter;configPath:string};
/** windowsBackend is internal local candidate authority, never an Agent JSON field. */
export function configureAgent(options:{target:string;origin:string;clientId:string;identityPath:string;clientPath:string;journalRoot:string;action?:string;repair?:boolean;privacyCheck?:(path:string,directory:boolean)=>void|Promise<void>;home?:string;env?:NodeJS.ProcessEnv;platform?:string;profilePath?:string;runtimeManifestPath?:string;verify?:()=>Promise<void>;windowsBackend?:WindowsConfigurationBackend}):Promise<{state:string;target:string;configPath:string;entryName:string;recovered?:boolean;unchanged?:boolean;reloadRequired?:boolean}>;
