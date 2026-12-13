import sys
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "apps/worker/src"))
from hermes_models import subscribed_models


class HermesModelsTest(unittest.TestCase):
    def tearDown(self):
        subscribed_models.cache_clear()

    def test_repeated_config_reads_query_once_and_keep_snapshot_immutable(self):
        loader = Mock(return_value=["model-a", "model-b"])
        module = types.ModuleType("hermes_cli.models")
        module._codex_catalog = loader
        with patch.dict(sys.modules, {"hermes_cli.models": module}):
            for _ in range(20):
                self.assertEqual(subscribed_models(), ("model-a", "model-b"))
            loader.assert_called_once_with("openai-codex", False)

    def test_directory_failure_is_not_disguised_as_success(self):
        module = types.ModuleType("hermes_cli.models")
        module._codex_catalog = Mock(side_effect=RuntimeError("catalog unavailable"))
        with patch.dict(sys.modules, {"hermes_cli.models": module}):
            with self.assertRaisesRegex(RuntimeError, "unavailable"):
                subscribed_models()


if __name__ == "__main__":
    unittest.main()
