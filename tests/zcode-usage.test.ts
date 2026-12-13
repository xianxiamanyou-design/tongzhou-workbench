import {it,expect} from 'vitest';
import {zcodeUsage} from '../apps/worker/src/zcode-usage.js';
const sample=()=>({authenticated:true,provider:'account:zai-start-plan',quota:{level:'Start Plan',limits:[{type:'model_usage',unitType:'tokens',number:100,usage:29,remaining:71,usageDetails:[{modelCode:'glm',displayName:'GLM',usage:29}],nextResetTime:1790726400000}]},subscriptions:[{name:'Trial',expiresAt:'2026-09-30T00:00:00Z'}]});
it('uses official total rather than used; never returns identity fields',()=>{
 const value=zcodeUsage({...sample(),identityMasked:'private'});
 expect(value.buckets[0]).toMatchObject({remaining:71,total:100,unit:'tokens',label:'GLM'});
 expect(value.plan).toBe('Trial');expect(JSON.stringify(value)).not.toContain('private');
 expect(value.status).toBe('unknown');
});
it('rejects other providers, malformed quotas and expired/unavailable entitlements',()=>{
 for(const patch of [{provider:'codex'},{authenticated:false},{startPlanExpired:true},{unavailableReason:'no_plan'},{quota:null},{quota:{level:null,limits:[{remaining:-1}]}}])expect(()=>zcodeUsage({...sample(),...patch})).toThrow();
});
