#!/usr/bin/env python3
"""Maintenance report attack fixtures; separate from the nine business Python tests."""
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
import xml.etree.ElementTree as ET

spec = importlib.util.spec_from_file_location("linux_validation", Path(__file__).with_name("linux-validation.py"))
validation = importlib.util.module_from_spec(spec)
spec.loader.exec_module(validation)
SECRET = "RAW_ACCOUNT_OR_TOKEN_MUST_NEVER_APPEAR"


class SafeReportFixtures(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="tz-safe-report-")
        self.root = Path(self.temporary.name)
        self.source = self.root / "source"
        self.source.mkdir()
        self.raw = self.root / "private.json"
        self.allowed = {"tests/synthetic.test.ts"}

    def tearDown(self):
        self.temporary.cleanup()

    def report(self, statuses=("passed",)):
        return {"numPassedTests": statuses.count("passed"), "numFailedTests": statuses.count("failed"),
                "numPendingTests": sum(x in {"pending", "skipped"} for x in statuses),
                "numTodoTests": statuses.count("todo"), "numTotalTests": len(statuses),
                "testResults": [{"name": str(self.source / "tests/synthetic.test.ts"), "status": "failed" if "failed" in statuses else "passed",
                                 "assertionResults": [{"status": status, "duration": 1.5, "fullName": SECRET,
                                                       "failureMessages": ["AssertionError " + SECRET]} for status in statuses]}]}

    def convert(self, raw):
        self.raw.write_text(json.dumps(raw))
        return validation.safe_test_report(self.raw, self.source, self.allowed)

    def failure(self, raw, code):
        with self.assertRaises(validation.ValidationFailure) as error:
            self.convert(raw)
        self.assertEqual(error.exception.code, code)
        self.assertNotIn(SECRET, str(error.exception))

    def summary(self, safe):
        return {"state": "available" if safe["countsConsistent"] else "diagnostic",
                **{key: safe[key] for key in ("passed", "failed", "skipped", "countsConsistent", "unfinishedCases")},
                "suiteFailures": len(safe["suiteFailures"])}

    def green_stages(self):
        return [{"exitCode": 0, "timedOut": False} for _ in validation.STAGES]

    def test_matching_result_and_redaction(self):
        safe = self.convert(self.report(("passed", "failed", "pending")))
        self.assertEqual((safe["passed"], safe["failed"], safe["skipped"]), (1, 1, 1))
        self.assertTrue(safe["countsConsistent"])
        self.assertEqual(safe["diagnosticReason"], 0)
        self.assertEqual([x["caseIndex"] for x in safe["testCases"]], [1, 2, 3])
        self.assertNotIn(SECRET, json.dumps(safe))
        passing = self.convert(self.report())
        self.assertTrue(validation.regression_succeeded(self.green_stages(), self.summary(passing), {"state": "passed"}))
        intentional = self.convert(self.report(("passed", "skipped", "todo")))
        self.assertTrue(intentional["countsConsistent"])
        self.assertEqual(intentional["reportedCounts"], {"passed": 1, "failed": 0, "skipped": 2})
        self.assertEqual(intentional["reportedStatusCounts"], {"pending": 1, "todo": 1, "total": 3})
        self.assertEqual([case["skipKind"] for case in intentional["testCases"][1:]], ["skipped", "todo"])
        self.assertTrue(validation.regression_succeeded(self.green_stages(), self.summary(intentional), {"state": "passed"}))
        unfinished = self.convert(self.report(("passed", "pending")))
        self.assertTrue(unfinished["countsConsistent"])
        self.assertEqual(unfinished["unfinishedCases"], 1)
        self.assertFalse(validation.regression_succeeded(self.green_stages(), self.summary(unfinished), {"state": "passed"}))

    def test_count_mismatch_keeps_cases_and_can_never_pass(self):
        raw = self.report()
        raw["numPassedTests"] = 2
        safe = self.convert(raw)
        self.assertEqual(safe["passed"], 1)
        self.assertEqual(safe["reportedCounts"], {"passed": 2, "failed": 0, "skipped": 0})
        self.assertFalse(safe["countsConsistent"])
        self.assertEqual(safe["diagnosticReason"], 7)
        self.assertEqual(safe["testCases"][0]["status"], "passed")
        self.assertFalse(validation.regression_succeeded(self.green_stages(), self.summary(safe), {"state": "passed"}))
        # Even a mistaken caller label cannot override the hard consistency gate.
        mislabeled = {**self.summary(safe), "state": "available"}
        self.assertFalse(validation.regression_succeeded(self.green_stages(), mislabeled, {"state": "passed"}))
        self.assertNotIn(SECRET, json.dumps(safe))
        for field in ("numTodoTests", "numTotalTests"):
            with self.subTest(field=field):
                raw = self.report(("passed", "skipped", "todo"))
                raw[field] += 1
                invalid = self.convert(raw)
                self.assertFalse(invalid["countsConsistent"])
                self.assertEqual(len(invalid["testCases"]), 3)
                self.assertFalse(validation.regression_succeeded(self.green_stages(), self.summary(invalid), {"state": "passed"}))

    def test_collection_failure_preserves_safe_xml_and_forces_failure(self):
        for index, assertions in enumerate(([], None, "omitted")):
            with self.subTest():
                raw = self.report(())
                suite_input = raw["testResults"][0]
                suite_input["status"] = "failed"
                suite_input["message"] = SECRET
                if assertions == "omitted":
                    del suite_input["assertionResults"]
                else:
                    suite_input["assertionResults"] = assertions
                safe = self.convert(raw)
                self.assertEqual(safe["suiteFailures"], [{"file": "tests/synthetic.test.ts", "kind": "collection_or_startup"}])
                self.assertFalse(validation.regression_succeeded(self.green_stages(), self.summary(safe), {"state": "passed"}))
                output = self.root / ("reports-" + str(index))
                output.mkdir(mode=0o700)
                validation.write_safe_tests(output, "a" * 40, safe)
                content = (output / "tests.xml").read_bytes()
                self.assertNotIn(SECRET.encode(), content)
                suite = ET.fromstring(content)
                self.assertEqual((suite.get("tests"), suite.get("failures")), ("1", "1"))
                self.assertEqual(suite[0].get("name"), "tests/synthetic.test.ts#collection")

    def test_unsafe_source_paths_are_rejected(self):
        for path in (self.root / "outside.test.ts", self.source / "tests/untracked.test.ts", self.source / "tests/helper.ts"):
            with self.subTest():
                raw = self.report()
                raw["testResults"][0]["name"] = str(path)
                self.failure(raw, "TZ_LINUX_REPORT_PATH")

    def test_unknown_status_is_rejected_without_raw_name(self):
        for status in ("future-status", []):
            with self.subTest():
                raw = self.report()
                raw["testResults"][0]["assertionResults"][0]["status"] = status
                self.failure(raw, "TZ_LINUX_REPORT_STATUS")

    def test_parse_schema_and_duration_bounds_are_rejected(self):
        self.raw.write_text("{" + SECRET)
        with self.assertRaises(validation.ValidationFailure) as error:
            validation.safe_test_report(self.raw, self.source, self.allowed)
        self.assertEqual(error.exception.code, "TZ_LINUX_REPORT_PARSE")
        for value in (-1, True, "one"):
            with self.subTest():
                raw = self.report()
                raw["numPassedTests"] = value
                self.failure(raw, "TZ_LINUX_REPORT_SCHEMA")
                for field in ("numTodoTests", "numTotalTests"):
                    raw = self.report()
                    raw[field] = value
                    self.failure(raw, "TZ_LINUX_REPORT_SCHEMA")
        for value in (False, -1, float("nan"), 1800001):
            with self.subTest():
                raw = self.report()
                raw["testResults"][0]["assertionResults"][0]["duration"] = value
                self.failure(raw, "TZ_LINUX_REPORT_DURATION")


if __name__ == "__main__":
    os.umask(0o077)
    result = unittest.TextTestRunner(stream=io.StringIO()).run(unittest.defaultTestLoader.loadTestsFromTestCase(SafeReportFixtures))
    print(json.dumps({"tests": result.testsRun, "success": result.wasSuccessful()}))
    raise SystemExit(0 if result.wasSuccessful() else 1)
