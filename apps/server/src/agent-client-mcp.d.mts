export function startAgentMcp(request:(endpoint:string,body?:Record<string,unknown>)=>Promise<unknown>):Promise<void>;
export function checkAgentMcp(clientPath:string,identityPath:string):Promise<void>;
