import {beforeEach,describe,expect,it,vi} from 'vitest';
const fake=vi.hoisted(()=>({connect:vi.fn(),listTools:vi.fn(),callTool:vi.fn(),clientClose:vi.fn(),transportClose:vi.fn(),transportOptions:vi.fn()}));
vi.mock('@modelcontextprotocol/sdk/client/index.js',()=>({Client:class{
 connect=fake.connect;listTools=fake.listTools;callTool=fake.callTool;close=fake.clientClose;
}}));
vi.mock('@modelcontextprotocol/sdk/client/stdio.js',()=>({StdioClientTransport:class{
 constructor(options:unknown){fake.transportOptions(options);}close=fake.transportClose;
}}));
import {checkAgentMcp} from '../apps/server/src/agent-client-mcp.mjs';

const names=['tongzhou_identity','tongzhou_projects','tongzhou_read_project','tongzhou_read_version','tongzhou_tasks','tongzhou_task','tongzhou_claim_task','tongzhou_progress','tongzhou_submit_result'];
beforeEach(()=>{
 for(const value of Object.values(fake))value.mockReset();
 fake.connect.mockResolvedValue(undefined);fake.clientClose.mockResolvedValue(undefined);fake.transportClose.mockResolvedValue(undefined);
 fake.listTools.mockResolvedValue({tools:[...names,'tongzhou_read_continuations'].map(name=>({name}))});
 fake.callTool.mockResolvedValue({content:[{type:'text',text:'{"connection":{"id":"SYNTHETIC"}}'}]});
});
function check(platform:string){
 const descriptor=Object.getOwnPropertyDescriptor(process,'platform')!;
 try{Object.defineProperty(process,'platform',{...descriptor,value:platform});return checkAgentMcp("D:\\同舟 '客户端.mjs","E:\\本人 空格\\身份.json");}
 finally{Object.defineProperty(process,'platform',descriptor);}
}
describe('zero-model MCP configuration check (simulated SDK, not native client proof)',()=>{
 it.each([['win32',120000],['darwin',15000]] as const)('waits for %s startup separately from bounded read requests',async(platform,startupTimeout)=>{
  await check(platform);
  expect(fake.connect.mock.calls[0]![1]).toEqual({timeout:startupTimeout});
  expect(fake.listTools).toHaveBeenCalledWith({},{timeout:15000});
  expect(fake.callTool).toHaveBeenCalledExactlyOnceWith({name:'tongzhou_identity',arguments:{}},undefined,{timeout:15000});
  expect(fake.transportOptions).toHaveBeenCalledWith({command:process.execPath,args:["D:\\同舟 '客户端.mjs",'--mcp',"E:\\本人 空格\\身份.json"],stderr:'pipe'});
  expect(fake.clientClose).toHaveBeenCalledTimes(1);expect(fake.transportClose).toHaveBeenCalledTimes(1);
 });
 it('rejects an unrecognized or duplicated tool without trying a task or retrying the connection',async()=>{
  for(const tools of [[...names,names[0]],[...names,'synthetic_unrecognized_tool']]){
   fake.listTools.mockResolvedValue({tools:tools.map(name=>({name}))});
   await expect(check('win32')).rejects.toThrow('unexpected tools');
  }
  expect(fake.connect).toHaveBeenCalledTimes(2);expect(fake.listTools).toHaveBeenCalledTimes(2);expect(fake.callTool).not.toHaveBeenCalled();
  expect(fake.clientClose).toHaveBeenCalledTimes(2);expect(fake.transportClose).toHaveBeenCalledTimes(2);
 });
 it('keeps a refused identity check separate from task execution and closes the diagnostic transport',async()=>{
  fake.callTool.mockResolvedValue({isError:true});
  await expect(check('win32')).rejects.toThrow('identity refused');
  expect(fake.callTool).toHaveBeenCalledTimes(1);expect(fake.connect).toHaveBeenCalledTimes(1);
  expect(fake.clientClose).toHaveBeenCalledTimes(1);expect(fake.transportClose).toHaveBeenCalledTimes(1);
 });
});
