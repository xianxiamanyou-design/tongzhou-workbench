import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "apps/worker/src"))
from hermes_outcome import classify_outcome


class HermesOutcomeTest(unittest.TestCase):
    def test_success_needs_explicit_completion(self):
        self.assertEqual(classify_outcome({"completed": True, "failed": False}, "end_turn"), "end_turn")
        self.assertEqual(classify_outcome(None, "end_turn"), "refusal")
        self.assertEqual(classify_outcome({"final_response": "Error: exception"}, "end_turn"), "refusal")

    def test_failures_and_limits_cannot_be_success(self):
        self.assertEqual(classify_outcome({"completed": False, "failed": True}, "end_turn"), "refusal")
        self.assertEqual(classify_outcome({"completed": True, "error": "provider error"}, "end_turn"), "refusal")
        self.assertEqual(classify_outcome({"completed": False, "turn_exit_reason": "max_iterations_reached(16/16)"}, "end_turn"), "max_turn_requests")
        self.assertEqual(classify_outcome({"completed": True}, "refusal"), "refusal")

    def test_cancelled_turn(self):
        self.assertEqual(classify_outcome({"interrupted": True}, "end_turn"), "cancelled")
        self.assertEqual(classify_outcome(None, "cancelled"), "cancelled")


if __name__ == "__main__":
    unittest.main()
