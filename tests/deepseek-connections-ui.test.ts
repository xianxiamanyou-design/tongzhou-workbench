import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it,vi} from 'vitest';
import {DeepSeekConnectionForm} from '../apps/web/src/deepseek-connections.js';
import type {AgentConnection} from '../packages/contracts/src/index.js';
import {api} from '../apps/web/src/main.js';
vi.mock('../apps/web/src/main.js',()=>({api:vi.fn(()=>{throw Error('render must not send');})}));
const c:AgentConnection={id:'original',ownerId:'owner',agent:'deepseek-harness',quotaGroup:'dsh',createdAt:'2026-10-24T00:00:00Z',
  name:'原连接 <script>bad()</script>',deepseek:{provider:'deepseek-official',model:'chosen-model',credentialId:'private-reference',
    thinking:'disabled',reasoningEffort:'off',maxOutputTokens:2048,streamIdleTimeoutMs:30000}};
it('initial rendering requires an explicit account source, without starting authorization or selecting a model',()=>{
  const html=renderToStaticMarkup(createElement(DeepSeekConnectionForm,{onSaved:async()=>{}}));
  expect(html).toContain('独立账号授权');expect(html).toContain('独立 API 计费');
  expect(html).toContain('同舟主动调用仍需');expect(html).not.toContain('<input');
  expect(api).not.toHaveBeenCalled();
});
it('existing configuration keeps the chosen model, never renders the credential reference and safely escapes labels',()=>{
  const html=renderToStaticMarkup(createElement(DeepSeekConnectionForm,{connection:c,onSaved:async()=>{}}));
  expect(html).toContain('value="chosen-model"');expect(html).not.toContain('private-reference');
  expect(html).toContain('留空保留原值');expect(html).not.toContain('<script>');
  expect(html).toContain('&lt;script&gt;');expect(api).not.toHaveBeenCalled();
});
it('a legacy desktop-account record offers independent authorization without an API credential form or inherited acceptance',()=>{
  const html=renderToStaticMarkup(createElement(DeepSeekConnectionForm,{connection:{...c,deepseek:{...c.deepseek!,provider:'deepseek-account'}},onSaved:async()=>{}}));
  expect(html).toContain('不能在这里自动换成');expect(html).toContain('核对原申请结果');
  expect(html).toContain('保存配置（不调用模型）');expect(html).toContain('不会重放');
  expect(html).not.toContain('type="password"');expect(html).not.toContain('private-reference');
  expect(html).toContain('disabled=""');expect(html).toContain('value="chosen-model"');
  expect(api).not.toHaveBeenCalled();
});
