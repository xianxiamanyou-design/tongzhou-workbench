import { describe, expect, it } from "vitest";
import { deliverySummary } from "../apps/web/src/delivery-summary.js";
import { appendRevisionDraft, revisionMatches, type RevisionDraft } from "../apps/web/src/revision-draft.js";
import type { CodeVersion, TaskDetail } from "../packages/contracts/src/index.js";
import type { ArtifactComment, BrowserVerification } from "../packages/contracts/src/project-work.js";

function fixture() {
  const version:CodeVersion={id:"current",taskId:"task",hash:"current-hash",parentId:"previous",files:[],diff:"",summary:"修改说明",partial:false,createdAt:"now",test:{command:"node --test",cwd:"fixture",output:"fixture tests passed",at:"now",source:"platform",status:"passed",exitCode:0,codeHash:"current-hash",afterCodeHash:"current-hash"}};
  const detail={task:{id:"task",kind:"code",adoptedVersionId:"previous"},versions:[{...version,id:"previous",hash:"previous-hash"},version],runs:[],reviews:[]} as unknown as TaskDetail;
  return {detail,version};
}
describe("交付摘要只归纳固定版本的已记录证据",()=>{
  it("排除旧版本、失败审阅和错误哈希的浏览器/批注，区分真实与模拟",()=>{
    const {detail,version}=fixture();
    detail.runs=[
      {id:"real",role:"review",inputVersionId:"current",state:"succeeded",simulated:false},
      {id:"mock",role:"review",inputVersionId:"current",state:"succeeded",simulated:true},
      {id:"failed",role:"review",inputVersionId:"current",state:"failed",simulated:false},
      {id:"old",role:"review",inputVersionId:"previous",state:"succeeded",simulated:false},
    ] as TaskDetail["runs"];
    detail.reviews=detail.runs.map(r=>({id:r.id,runId:r.id,versionId:r.inputVersionId})) as TaskDetail["reviews"];
    const comments=[{versionId:"current",versionHash:version.hash,state:"open"},{versionId:"current",versionHash:"wrong",state:"open"},{versionId:"previous",versionHash:"previous-hash",state:"open"}] as ArtifactComment[];
    const report={id:"browser",versionId:"current",versionHash:version.hash,simulated:true,state:"succeeded",visualStatus:"real_verified",actions:[{passed:true},{passed:false},{}]} as BrowserVerification;
    const summary=deliverySummary(detail,version,comments,[report,{...report,id:"wrong",versionHash:"wrong"},{...report,id:"old",versionId:"previous"}]);
    expect(summary).toMatchObject({isLatest:true,isAdopted:false,realReviews:1,simulatedReviews:1,openComments:1,testLabel:"代码测试通过 · 退出码 0"});
    expect(summary.browser).toEqual([{id:"browser",simulated:true,state:"succeeded",passed:1,failed:1,visualVerified:false}]);
    expect(summary.pending).toContain("此版本尚未采纳");
    expect(detail.task.adoptedVersionId).toBe("previous");
  });
  it("测试退出码为零也不能把另一份哈希算成当前通过；未报告生成模型保持未知",()=>{
    const {detail,version}=fixture();version.test.afterCodeHash="changed";version.runId="source";
    detail.runs=[{id:"source",simulated:false,agent:"codex",requestedModel:"request-model"}] as TaskDetail["runs"];
    const summary=deliverySummary(detail,version,[],[]);
    expect(summary.testLabel).toContain("校验不一致");expect(summary.pending).toContain(summary.testLabel);
    expect(summary.model).toContain("未知");expect(summary.model).not.toContain("request-model");
  });
  it("文稿不需要伪造代码测试，已采纳与最新各自独立",()=>{
    const {detail,version}=fixture();detail.task.kind="document";detail.task.adoptedVersionId=version.id;
    detail.versions.push({...version,id:"newer"});
    const summary=deliverySummary(detail,version,[],[]);
    expect(summary).toMatchObject({isLatest:false,isAdopted:true,testLabel:"文稿未运行代码测试",pending:[]});
  });
});
describe("批注修订草稿",()=>{
  const proposal:RevisionDraft={serial:1,taskId:"task",versionId:"v1",versionHash:"hash1",text:"来自固定版本 v1 的意见"};
  it("追加保留原输入，超限不返回被截断的草稿",()=>{
    expect(appendRevisionDraft("原输入\n",proposal)).toBe("原输入\n\n\n来自固定版本 v1 的意见");
    expect(appendRevisionDraft("",proposal)).toBe(proposal.text);
    expect(()=>appendRevisionDraft("原".repeat(8000),proposal)).toThrow("原输入已保留");
  });
  it("起点必须同时匹配版本标识与哈希，不跟随新版",()=>{
    expect(revisionMatches(proposal,{id:"v1",hash:"hash1"})).toBe(true);
    expect(revisionMatches(proposal,{id:"v2",hash:"hash1"})).toBe(false);
    expect(revisionMatches(proposal,{id:"v1",hash:"changed"})).toBe(false);
    expect(revisionMatches(proposal)).toBe(false);
  });
});
