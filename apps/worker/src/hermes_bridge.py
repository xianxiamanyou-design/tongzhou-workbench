"""Process-local ACP tool adapter. Uses installed Hermes; changes no upstream files.

Hermes owns its conversation loop and subscription authentication. All model tools
are routed through the workbench RPC boundary, with no shell or personal tools.
"""
import asyncio
import json
import os
import sys
from pathlib import Path
# Ask the installed official launcher for its interpreter, not its executable
# Python snippet. New dependency generations may require a newer Python ABI.
if os.environ.get('RELAY_HERMES_ROOT') and not os.environ.get('RELAY_HERMES_INTERPRETER_READY'):
    import subprocess
    root = Path(os.environ['RELAY_HERMES_ROOT']).resolve()
    launcher = root / '.hermes/bin/hermes'
    if launcher.is_file() and (root / 'pm/environments.py').is_file():
        result = subprocess.run([str(launcher), '--print-runtime-command'], capture_output=True, text=True, timeout=15, check=True)
        command = json.loads(result.stdout)
        interpreter = Path(command[0]).resolve()
        allowed = (Path.home() / '.hermes/tools').resolve()
        if not interpreter.is_relative_to(allowed) or not interpreter.name.startswith('python'):
            raise RuntimeError('Hermes 官方解释器路径未通过检查')
        os.environ['RELAY_HERMES_INTERPRETER_READY'] = '1'
        if interpreter != Path(sys.executable).resolve():
            os.execv(str(interpreter), [str(interpreter), '-I', '-B', str(Path(__file__).resolve()), *sys.argv[1:]])
# Official Python launchers may use runpy without adding the script directory.
# Import only this platform's sibling adapters, never the task working directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from hermes_outcome import classify_outcome
from hermes_models import subscribed_models

EFFORTS = ('none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max')

def inherit_system_proxy():
    """Respect an existing local macOS proxy in this bridge process only.

    Recent Hermes HTTP transports use env-only proxy selection. Explicit user
    settings and bypass rules win; no credentials, PAC, remote proxy or system
    preference is changed or copied into persistent platform configuration.
    """
    keys = ('HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy')
    if sys.platform != 'darwin' or any(os.environ.get(key) for key in keys):
        return False
    from urllib.request import getproxies, proxy_bypass
    from urllib.parse import urlsplit
    try:
        if proxy_bypass('chatgpt.com'):
            return False
        proxy = getproxies().get('https', '')
        parsed = urlsplit(proxy)
        if (parsed.scheme != 'http' or parsed.hostname not in ('127.0.0.1', '::1', 'localhost')
                or parsed.port is None or not 0 < parsed.port <= 65535
                or parsed.username is not None or parsed.password is not None
                or parsed.path not in ('', '/') or parsed.query or parsed.fragment):
            return False
    except (OSError, ValueError):
        return False
    os.environ['HTTPS_PROXY'] = proxy
    return True

sys.path.insert(0, os.environ['RELAY_HERMES_ROOT'])
# New official launchers select an already-installed dependency generation.
# Do not import hermes_bootstrap: its repair/update path is not a platform action.
if (Path(os.environ['RELAY_HERMES_ROOT']) / 'pm' / 'environments.py').is_file():
    from pm.environments import activate_dependencies
    activate_dependencies(Path(os.environ['RELAY_HERMES_ROOT']))
os.environ['HERMES_ACP_SKIP_CONFIGURED_MCP'] = '1'

import hermes_cli.config as config_module
_load_config = config_module.load_config

def scoped_config(*args, **kwargs):
    cfg = dict(_load_config(*args, **kwargs))
    selected = os.environ.get('RELAY_TASK_MODEL')
    if selected:
        if selected not in subscribed_models():
            raise RuntimeError('所选模型不在 Hermes GPT 订阅目录中')
        cfg['model'] = {**(cfg.get('model') if isinstance(cfg.get('model'), dict) else {}), 'default': selected}
    cfg.update(mcp_servers={}, plugins={'enabled': False}, memory={'enabled': False},
               honcho={'enabled': False}, auto_title=False, background_review={'enabled': False}, tool_search={'enabled': 'off'})
    cfg['tools'] = {**(cfg.get('tools') or {}), 'tool_search': {'enabled': 'off'}}
    return cfg

config_module.load_config = scoped_config
import hermes_cli.plugins
hermes_cli.plugins.discover_plugins = lambda *args, **kwargs: []
import acp
from acp_adapter.server import HermesACPAgent
from acp_adapter.session import SessionManager
from hermes_state import SessionDB
from tools.registry import registry
from toolsets import create_custom_toolset
from run_agent import AIAgent
from hermes_cli.runtime_provider import resolve_runtime_provider

class WorkbenchSessions(SessionManager):
    def _get_db(self):
        path = os.environ.get('RELAY_SESSION_DB')
        if not path:
            return None
        if self._db_instance is None:
            target = Path(path)
            target.parent.mkdir(parents=True, exist_ok=True)
            self._db_instance = SessionDB(db_path=target)
        return self._db_instance  # Platform-dedicated history, never the personal Hermes database.

    def _make_agent(self, *, session_id, cwd, model=None, **kwargs):
        discussion = os.environ.get('RELAY_TASK_KIND') == 'discussion'
        cfg = scoped_config()
        mc = cfg.get('model', {})
        default_model = mc.get('default', '') if isinstance(mc, dict) else str(mc)
        provider = mc.get('provider') if isinstance(mc, dict) else None
        runtime = resolve_runtime_provider(requested=provider)
        from urllib.parse import urlparse
        endpoint = urlparse(runtime.get('base_url') or '')
        if runtime.get('provider') != 'openai-codex' or endpoint.hostname != 'chatgpt.com' or not endpoint.path.startswith('/backend-api/codex'):
            raise RuntimeError('首版 Hermes 仅接受已配置的 GPT 订阅来源，不自动切换其他供应商')
        if runtime.get('api_mode') == 'codex_app_server':
            raise RuntimeError('Hermes 当前整回合委派模式无法约束工具；请使用其独立 Hermes 执行循环')
        selected_model = model or default_model
        effort = os.environ.get('RELAY_TASK_EFFORT', '')
        from agent.reasoning_effort import codex_supported_efforts
        if effort and (effort not in EFFORTS or effort not in codex_supported_efforts(selected_model)):
            raise RuntimeError('所选思考强度不受 Hermes 当前模型支持')
        reasoning_config = ({'enabled': False} if effort == 'none' else
                            {'enabled': True, 'effort': effort} if effort else None)
        agent = AIAgent(model=model or default_model, provider=runtime.get('provider'),
            api_mode=runtime.get('api_mode'), base_url=runtime.get('base_url'), api_key=runtime.get('api_key'),
            enabled_toolsets=[] if discussion else ['relay-workbench'], platform='acp', quiet_mode=True,
            session_id=session_id, session_db=self._get_db(), skip_context_files=True, skip_memory=True,
            reasoning_config=reasoning_config,
            skip_background_review=True, load_soul_identity=False, max_iterations=16,
            run_budget_seconds=600, save_trajectories=False,
            ephemeral_system_prompt=('Answer only from the supplied question and context. Do not use tools, web or files.'
                if discussion else 'Use only workbench_tool. Work only on the supplied example. Do not call other tools.'))
        agent.session_cwd = cwd
        agent._print_fn = lambda *a, **kw: None
        # Fail closed if upstream initialization adds a tool outside our single tool.
        definitions = getattr(agent, 'tools', None)
        expected = set() if discussion else {'workbench_tool'}
        if definitions is None or {t.get('function', t).get('name') for t in definitions} != expected:
            names = sorted(t.get('function', t).get('name', '?') for t in (definitions or []))
            raise RuntimeError('Hermes 工具集合不符合约定，拒绝启动：' + ', '.join(names))
        return agent

class WorkbenchACP(HermesACPAgent):
    def _ensure_workbench_tool(self):
        if getattr(self, '_workbench_tool_ready', False):
            return
        loop = asyncio.get_running_loop()
        def tool(args, **unused):
            future = asyncio.run_coroutine_threadsafe(self._conn.ext_method('workbench/tool', args), loop)
            return json.dumps(future.result(timeout=300), ensure_ascii=False)
        registry.register(name='workbench_tool', toolset='relay-workbench',
            schema={'name':'workbench_tool','description':'List/read/write files in the authorized example, or request its tests.',
                'parameters':{'type':'object','properties':{'action':{'type':'string','enum':['list','read','write','test']},
                    'path':{'type':'string'},'content':{'type':'string'}},'required':['action'],'additionalProperties':False}},
            handler=tool)
        create_custom_toolset('relay-workbench', 'Workbench controlled file tools', tools=['workbench_tool'])
        self._workbench_tool_ready = True

    async def ext_method(self, method, params):
        from acp.exceptions import RequestError
        if method == 'workbench/model_capabilities':
            from agent.reasoning_effort import codex_supported_efforts
            return {'models': [{'id': model, 'supportedReasoningEfforts': list(codex_supported_efforts(model))}
                               for model in subscribed_models()]}
        if method != 'workbench/session_info':
            raise RequestError.method_not_found('_' + method)
        try:
            session_id = str((params or {}).get('sessionId') or '')
            state = await asyncio.to_thread(self.session_manager.get_session, session_id)
            if state is None:
                raise RuntimeError('Hermes 平台专用会话不存在')
            return {
                'sessionId': state.session_id,
                'model': str(state.model or ''),
                'agentModel': str(getattr(state.agent, 'model', '') or ''),
                'reasoningConfig': getattr(state.agent, 'reasoning_config', None),
            }
        except RequestError:
            raise
        except Exception as exc:
            raise RequestError(-32000, 'Hermes 会话状态检查失败：' + str(exc)[:300]) from None

    def _run_agent_turn(self, **kwargs):
        result = super()._run_agent_turn(**kwargs)
        self._workbench_result = result
        return result

    async def prompt(self, prompt, session_id, **kwargs):
        self._workbench_result = None
        response = await super().prompt(prompt=prompt, session_id=session_id, **kwargs)
        reason = classify_outcome(self._workbench_result, response.stop_reason)
        if reason == response.stop_reason:
            return response
        from acp.schema import PromptResponse
        return PromptResponse(stop_reason=reason, usage=response.usage)

    def _build_model_state(self, state):
        from acp.schema import SessionModelState, ModelInfo
        return SessionModelState(current_model_id=state.model,
            available_models=[ModelInfo(model_id=m, name=m) for m in subscribed_models()])

    async def new_session(self, cwd, mcp_servers=None, **kwargs):
        if mcp_servers:
            raise RuntimeError('首版不加载外部 MCP')
        if os.environ.get('RELAY_TASK_KIND') != 'discussion':
            self._ensure_workbench_tool()
        try:
            return await super().new_session(cwd=cwd, mcp_servers=[], **kwargs)
        except Exception as exc:
            import re
            from acp.exceptions import RequestError
            message = re.sub(r'(token|secret|api_key)\s*[:=]\s*\S+', r'\1=[redacted]', str(exc), flags=re.I)
            raise RequestError(-32000, message[:400]) from None

    async def load_session(self, cwd, session_id, mcp_servers=None, **kwargs):
        if mcp_servers:
            raise RuntimeError('首版不加载外部 MCP')
        if os.environ.get('RELAY_TASK_KIND') != 'discussion':
            self._ensure_workbench_tool()
        return await super().load_session(cwd=cwd, session_id=session_id, mcp_servers=[], **kwargs)

async def main():
    from acp_adapter.entry import _setup_logging, _load_env
    _setup_logging()
    _load_env()  # Authentication stays inside installed Hermes; never returned over RPC.
    inherit_system_proxy()
    await acp.run_agent(WorkbenchACP(session_manager=WorkbenchSessions()), use_unstable_protocol=True)

if __name__ == '__main__':
    asyncio.run(main())
