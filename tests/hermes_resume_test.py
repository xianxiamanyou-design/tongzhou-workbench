import pathlib
import unittest


class HermesResumeIsolationTests(unittest.TestCase):
    def test_bridge_uses_platform_database_and_never_personal_history_for_runs(self):
        source = pathlib.Path("apps/worker/src/hermes_bridge.py").read_text(encoding="utf-8")
        self.assertIn("RELAY_SESSION_DB", source)
        self.assertIn("SessionDB(db_path=target)", source)
        self.assertIn("session_db=self._get_db()", source)
        self.assertNotIn("return None  # Platform owns records", source)

    def test_connector_loads_existing_session_instead_of_silently_creating_one(self):
        source = pathlib.Path("apps/worker/src/connectors.ts").read_text(encoding="utf-8")
        self.assertIn('"session/load",', source)
        self.assertNotIn('"session/resume",', source)
        self.assertIn("Hermes 平台专用会话不存在，未发送任务正文", source)

    def test_bridge_registers_controlled_tool_before_restoring_a_session(self):
        source = pathlib.Path("apps/worker/src/hermes_bridge.py").read_text(encoding="utf-8")
        self.assertIn("def _ensure_workbench_tool", source)
        load = source.index("async def load_session")
        ensure = source.index("self._ensure_workbench_tool()", load)
        restore = source.index("super().load_session", load)
        self.assertLess(ensure, restore)


if __name__ == "__main__":
    unittest.main()
