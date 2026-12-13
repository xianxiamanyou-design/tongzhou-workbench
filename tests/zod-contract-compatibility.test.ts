import {describe,expect,it} from 'vitest';
import {z} from 'zod';
import {continuationInputSchema} from '../packages/contracts/src/continuity.js';
import {delegationInputSchema} from '../packages/contracts/src/execution-control.js';
import {agentGatewayAssignSchema,agentGatewayClaimJobSchema,agentGatewayPrepareSchema} from '../apps/server/src/agent-gateway.js';

// Persisted identifiers used Zod 3's hexadecimal GUID shape, without UUID
// version/variant restrictions. The v4 migration must preserve that contract.
const legacyId='12345678-1234-0234-1234-123456789abc';
const prepare={name:'合成客户端',agentLabel:'无模型',projectIds:['project-1'],scopes:['project.read']};

describe('Zod migration preserves existing input contracts',()=>{
 it('uses the v4 schema converter while retaining the MCP UUID format',()=>{
  expect(z.toJSONSchema(agentGatewayClaimJobSchema)).toMatchObject({type:'object',properties:{requestId:{type:'string',format:'uuid'}},required:['requestId'],additionalProperties:false});
 });
 it.each([legacyId,legacyId.toUpperCase(),'00000000-0000-0000-0000-000000000000','ffffffff-ffff-ffff-ffff-ffffffffffff','12345678-1234-4234-9234-123456789abc'])('accepts the previously valid identifier %s',requestId=>{
  expect(continuationInputSchema.parse({requestId}).requestId).toBe(requestId);
  expect(agentGatewayClaimJobSchema.parse({requestId})).toEqual({requestId});
 });
 it.each(['','12345678123442349234123456789abc','12345678-1234-4234-9234-123456789abg','../12345678-1234-4234-9234-123456789abc',`${legacyId}\n`,null,12])('rejects an identifier outside the existing shape: %s',requestId=>{
  expect(continuationInputSchema.safeParse({requestId}).success).toBe(false);
  expect(agentGatewayClaimJobSchema.safeParse({requestId}).success).toBe(false);
 });
 it('keeps default values, optional omission, strict objects and explicit false',()=>{
  expect(continuationInputSchema.parse({requestId:legacyId})).toStrictEqual({requestId:legacyId,completed:'',remaining:'',nextStep:''});
  expect(continuationInputSchema.parse({requestId:legacyId,versionId:undefined,completed:undefined})).toStrictEqual({requestId:legacyId,versionId:undefined,completed:'',remaining:'',nextStep:''});
  const input={memberId:'member',connectionId:'connection',model:'fixture'};
  const expected={...input,roles:['develop','revise','review'],minutes:60,maxCalls:3,perCallMs:600000,totalMs:1200000,canAdopt:true};
  expect(delegationInputSchema.parse(input)).toStrictEqual(expected);
  expect(delegationInputSchema.parse({...input,canAdopt:false}).canAdopt).toBe(false);
  const first=delegationInputSchema.parse(input);first.roles.pop();
  expect(delegationInputSchema.parse(input)).toStrictEqual(expected);
  for(const value of [{...input,minutes:null},{...input,minutes:'60'},{...input,minutes:0},{...input,extra:true},{connectionId:'connection',model:'fixture'}])expect(delegationInputSchema.safeParse(value).success).toBe(false);
 });
 it('retains the coupled parent-version constraint and permissions policy refinement',()=>{
  const input={connectionId:legacyId,taskId:legacyId,instruction:'合成任务',requestId:legacyId};
  expect(agentGatewayAssignSchema.parse(input)).toEqual(input);
  expect(agentGatewayAssignSchema.safeParse({...input,parentVersionId:legacyId}).success).toBe(false);
  expect(agentGatewayAssignSchema.safeParse({...input,parentHash:'a'.repeat(64)}).success).toBe(false);
  expect(agentGatewayAssignSchema.safeParse({...input,parentVersionId:legacyId,parentHash:'a'.repeat(64)}).success).toBe(true);
  expect(agentGatewayPrepareSchema.safeParse({...prepare,projectScope:'all-accessible',dataAccess:'project'}).success).toBe(false);
  expect(agentGatewayPrepareSchema.safeParse({...prepare,projectIds:[],projectScope:'all-accessible',dataAccess:'task'}).success).toBe(true);
 });
 it('rejects an oversized constrained array before collecting each invalid element',async()=>{
  // 21 elements are enough to exercise the original defect; no stress/OOM input.
  const input={...prepare,projectIds:Array(21).fill(0)};
  for(const result of [agentGatewayPrepareSchema.safeParse(input),await agentGatewayPrepareSchema.safeParseAsync(input)]){
   expect(result.success).toBe(false);
   if(result.success)throw Error('Oversized project list was accepted');
   expect(result.error.issues).toHaveLength(1);
   expect(result.error.issues[0]).toMatchObject({code:'too_big',path:['projectIds']});
  }
  expect(agentGatewayPrepareSchema.safeParse({...prepare,projectIds:Array.from({length:20},(_,i)=>`project-${i}`)}).success).toBe(true);
  expect(agentGatewayPrepareSchema.safeParse({...prepare,projectIds:[0]}).success).toBe(false);
 });
});
