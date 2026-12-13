#!/usr/bin/env python3
"""Maintenance-only full regression on an ephemeral GitHub Linux x64 runner.

No deployment, real Agent, account, model or production storage operations.
Raw child output exists only in disposable private storage and is never uploaded.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ET

NODE_VERSION = "v24.16.0"
NODE_SHA256 = "b2959781cc5a74c357ffa02367efa8a0330cbb1c9cb347732fdfaaaca381cbcd"
NPM_TREE_SHA256 = "a81a260d08e40ac06f27af8d9c4ecfce8b4e33bc0fa81cad1ac169ec1fc666ce"
ROOT_FILES = {"package.json", "package-lock.json", "tsconfig.json", "vitest.config.ts", "playwright.config.ts", "README.md", "AGENTS.md", ".gitignore", ".npmrc", "启动协作台.command", "设备端-Windows.cmd"}
SOURCE_PREFIXES = ("apps/", "packages/", "scripts/", "tests/")
STAGES = {"npm-ci-independent-copy", "typecheck", "independent-production-build", "full-vitest", "python-nine"}
REPORT_REASON_CODES = {
    "TZ_LINUX_REPORT_PARSE": 1, "TZ_LINUX_REPORT_SCHEMA": 2,
    "TZ_LINUX_REPORT_PATH": 3, "TZ_LINUX_REPORT_STATUS": 4,
    "TZ_LINUX_REPORT_DURATION": 5, "TZ_LINUX_REPORT_EMPTY": 6,
    "TZ_LINUX_REPORT_COUNTS": 7,
}
LIMITATIONS = [
    "GitHub Ubuntu x64 runner regression is not Tencent cloud deployment or the real Mac-to-cloud 46-step chain.",
    "Full Vitest includes synthetic protocol, API and loopback server fixtures; no real Agent or paid model calls.",
    "Unsupported operating-system capabilities must report their real result; this workflow does not spoof macOS or skip whole files.",
    "No desktop, browser, Mac-to-Windows, sleep, production account or production data acceptance.",
    "Only fixed safe result metadata is uploaded; raw logs, fixture inputs, storage and reports are deleted.",
]


class ValidationFailure(Exception):
    def __init__(self, code):
        self.code = code


def fail(code):
    raise ValidationFailure(code)


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def file_hash(path):
    result = hashlib.sha256()
    with path.open("rb") as stream:
        for part in iter(lambda: stream.read(1024 * 1024), b""):
            result.update(part)
    return result.hexdigest()


def plain_parents(path):
    for parent in (path, *path.parents):
        if parent.is_symlink() or not parent.is_dir():
            fail("TZ_LINUX_PATH")


def source_paths(source):
    raw = subprocess.check_output(["git", "ls-files", "-z", "--", "."], cwd=source)
    selected = sorted({x.decode("utf-8") for x in raw.split(b"\0") if x}, key=lambda x: x.encode())
    selected = [x for x in selected if x in ROOT_FILES or x.startswith(SOURCE_PREFIXES)]
    for name in selected:
        parts = Path(name).parts
        if Path(name).is_absolute() or any(x in {"..", ".local", "node_modules", "dist", ".git", "__pycache__"} for x in parts) or any(ord(x) < 32 for x in name):
            fail("TZ_LINUX_SOURCE")
        if any(x.startswith(".env") or x.endswith((".sqlite", ".db", ".key", ".pem")) for x in parts):
            fail("TZ_LINUX_SOURCE")
    if not selected or len(selected) > 10000:
        fail("TZ_LINUX_SOURCE")
    return selected


def source_snapshot(source, selected):
    entries = []
    for name in selected:
        path = source / name
        plain_parents(path.parent)
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            fail("TZ_LINUX_SOURCE")
        entries.append({"path": name, "size": info.st_size, "mode": stat.S_IMODE(info.st_mode), "sha256": file_hash(path)})
    return {"files": len(entries), "sha256": digest(entries), "entries": entries}


def tree_snapshot(root, workspaces=None, npm=False):
    plain_parents(root)
    root = root.resolve()
    workspaces = workspaces or {}
    entries = []
    total = 0
    for directory, dirs, files in os.walk(root, followlinks=False):
        for name in sorted(dirs + files, key=lambda x: x.encode()):
            path = Path(directory) / name
            relative = path.relative_to(root).as_posix()
            info = path.lstat()
            if len(entries) >= 100000 or any(ord(x) < 32 for x in relative):
                fail("TZ_LINUX_TREE")
            entry = {"path": relative}
            if stat.S_ISLNK(info.st_mode):
                target = os.readlink(path)
                resolved = path.resolve(strict=True)
                if npm or Path(target).is_absolute() or (not resolved.is_relative_to(root) and workspaces.get(relative) != resolved):
                    fail("TZ_LINUX_TREE")
                entry.update(kind="symlink", target=target)
            elif stat.S_ISDIR(info.st_mode):
                entry.update(kind="directory")
            elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                total += info.st_size
                if total > 1536 * 1024 * 1024:
                    fail("TZ_LINUX_TREE")
                entry.update(kind="file", size=info.st_size, sha256=file_hash(path))
            else:
                fail("TZ_LINUX_TREE")
            if not npm:
                entry["mode"] = stat.S_IMODE(info.st_mode)
            entries.append(entry)
    entries.sort(key=lambda x: x["path"].encode())
    return {"entries": len(entries), "sha256": digest(entries)}


def workspace_links(source):
    links = {}
    for parent in ("apps", "packages"):
        for package in (source / parent).glob("*/package.json"):
            name = json.loads(package.read_text())["name"]
            if not isinstance(name, str) or not re.fullmatch(r"(?:@[a-z0-9._-]+/)?[a-z0-9._-]+", name):
                fail("TZ_LINUX_DEPENDENCY")
            links[name] = package.parent.resolve()
    return links


def write_safe_file(reports, name, content):
    info = reports.lstat()
    if name not in {"summary.json", "tests.json", "tests.xml"} or not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        fail("TZ_LINUX_REPORT")
    descriptor = os.open(reports / name, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid():
            fail("TZ_LINUX_REPORT")
        os.fchmod(descriptor, 0o600)
        os.ftruncate(descriptor, 0)
        with os.fdopen(descriptor, "wb", closefd=False) as stream:
            stream.write(content)
    finally:
        os.close(descriptor)


def safe_test_report(raw_path, source, allowed_sources):
    if not raw_path.is_file() or raw_path.is_symlink() or raw_path.stat().st_size > 32 * 1024 * 1024:
        fail("TZ_LINUX_REPORT_SCHEMA")
    try:
        raw = json.loads(raw_path.read_text())
    except (ValueError, UnicodeError):
        fail("TZ_LINUX_REPORT_PARSE")
    if not isinstance(raw, dict) or not isinstance(raw.get("testResults"), list) or len(raw["testResults"]) > 2000:
        fail("TZ_LINUX_REPORT_SCHEMA")
    cases = []
    suite_failures = []
    counts = {"passed": 0, "failed": 0, "skipped": 0}
    skip_statuses = {"pending": 0, "skipped": 0, "todo": 0}
    seen_suites = set()
    for suite in raw["testResults"]:
        if not isinstance(suite, dict) or not isinstance(suite.get("name"), str) or len(suite["name"]) > 16384:
            fail("TZ_LINUX_REPORT_SCHEMA")
        path = Path(suite["name"])
        if not path.is_absolute() or not path.is_relative_to(source):
            fail("TZ_LINUX_REPORT_PATH")
        relative = path.relative_to(source).as_posix()
        if relative not in allowed_sources or not relative.startswith("tests/") or not relative.endswith(".test.ts"):
            fail("TZ_LINUX_REPORT_PATH")
        if relative in seen_suites:
            fail("TZ_LINUX_REPORT_SCHEMA")
        seen_suites.add(relative)
        assertions = suite.get("assertionResults")
        # A collection failure may omit per-case assertions entirely. It is
        # still safe source-bound failure evidence, never an empty passing suite.
        if assertions is None and suite.get("status") == "failed":
            assertions = []
        if not isinstance(assertions, list) or len(assertions) > 20000 or not isinstance(suite.get("status"), str) or suite["status"] not in {"passed", "failed", "pending", "skipped", "todo"}:
            fail("TZ_LINUX_REPORT_SCHEMA")
        if suite["status"] == "failed" and not assertions:
            suite_failures.append({"file": relative, "kind": "collection_or_startup"})
        for index, case in enumerate(assertions, 1):
            if not isinstance(case, dict):
                fail("TZ_LINUX_REPORT_SCHEMA")
            status = case.get("status")
            if not isinstance(status, str) or status not in {"passed", "failed", "skipped", "pending", "todo"}:
                fail("TZ_LINUX_REPORT_STATUS")
            original_status = status
            if status in skip_statuses:
                skip_statuses[status] += 1
            status = status if status in {"passed", "failed"} else "skipped"
            duration = case.get("duration", 0)
            duration = 0 if duration is None else duration
            if isinstance(duration, bool) or not isinstance(duration, (int, float)) or not math.isfinite(duration) or not 0 <= duration <= 1800000 or len(cases) >= 20000:
                fail("TZ_LINUX_REPORT_DURATION")
            counts[status] += 1
            messages = case.get("failureMessages", [])
            messages = "\n".join(x[:8192] for x in messages[:16] if isinstance(x, str)) if isinstance(messages, list) else ""
            kind = "passed" if status == "passed" else "skipped"
            if status == "failed":
                kind = "unsupported_os" if any(x in messages for x in ("首版测试隔离仅实现 macOS", "请使用准备窗口提供的固定运行环境")) else "assertion" if "AssertionError" in messages or "expected " in messages else "test_error"
            # Source-relative case IDs only: discard fullName, input, stderr and exceptions.
            safe_case = {"file": relative, "caseIndex": index, "status": status, "durationMs": round(duration, 3), "resultKind": kind}
            if status == "skipped":
                safe_case["skipKind"] = original_status
            cases.append(safe_case)
    # Vitest reports intentional todo cases separately from pending/skipped.
    # XML uses one skipped bucket, but both upstream counters and the total
    # must match the actual source-bound cases before accepting this report.
    reported_statuses = {"pending": raw.get("numPendingTests"), "todo": raw.get("numTodoTests"), "total": raw.get("numTotalTests")}
    raw_counts = {"passed": raw.get("numPassedTests"), "failed": raw.get("numFailedTests"), **reported_statuses}
    if any(type(value) is not int or not 0 <= value <= 20000 for value in raw_counts.values()):
        fail("TZ_LINUX_REPORT_SCHEMA")
    reported = {"passed": raw_counts["passed"], "failed": raw_counts["failed"], "skipped": reported_statuses["pending"] + reported_statuses["todo"]}
    if not cases and not suite_failures:
        fail("TZ_LINUX_REPORT_EMPTY")
    consistent = (reported == counts and reported_statuses["pending"] == skip_statuses["pending"] + skip_statuses["skipped"]
                  and reported_statuses["todo"] == skip_statuses["todo"] and reported_statuses["total"] == len(cases)
                  and sum(reported.values()) == reported_statuses["total"])
    # Valid source/case metadata remains useful for diagnosis when Vitest's
    # aggregate counts disagree. This is never accepted as a passing report.
    return {**counts, "testCases": cases, "suiteFailures": suite_failures,
            "countsConsistent": consistent, "reportedCounts": reported, "reportedStatusCounts": reported_statuses,
            "unfinishedCases": skip_statuses["pending"],
            "diagnosticReason": 0 if consistent else REPORT_REASON_CODES["TZ_LINUX_REPORT_COUNTS"]}


def regression_succeeded(stages, tests, python):
    return (len(stages) == len(STAGES) and all(x["exitCode"] == 0 and not x["timedOut"] for x in stages)
            and tests.get("state") == "available" and tests.get("countsConsistent") is True
            and tests["failed"] == 0 and tests.get("suiteFailures") == 0 and tests.get("unfinishedCases") == 0 and python["state"] == "passed")


def write_safe_tests(reports, commit, safe):
    write_safe_file(reports, "tests.json", json.dumps({"sourceCommit": commit, **safe}, indent=2).encode())
    suite = ET.Element("testsuite", name="Tongzhou Linux x64 full regression", tests=str(len(safe["testCases"])), failures=str(safe["failed"]), skipped=str(safe["skipped"]))
    for case in safe["testCases"]:
        child = ET.SubElement(suite, "testcase", name=case["file"] + "#" + str(case["caseIndex"]), time=str(case["durationMs"] / 1000))
        if case["status"] == "failed":
            ET.SubElement(child, "failure", message="Linux regression failed; inspect the exact source case.")
        elif case["status"] == "skipped":
            ET.SubElement(child, "skipped")
    for failure in safe["suiteFailures"]:
        child = ET.SubElement(suite, "testcase", name=failure["file"] + "#collection")
        ET.SubElement(child, "failure", message="Test file collection or startup failed.")
    suite.set("tests", str(len(safe["testCases"]) + len(safe["suiteFailures"])))
    suite.set("failures", str(safe["failed"] + len(safe["suiteFailures"])))
    write_safe_file(reports, "tests.xml", ET.tostring(suite, encoding="utf-8", xml_declaration=True))


def invoke_stage(name, command, source, env, logs, timeout_seconds, summary, save):
    if name not in STAGES:
        fail("TZ_LINUX_STAGE")
    print("Running " + name, flush=True)
    started = time.monotonic()
    timed_out = False
    with (logs / (name + ".log")).open("xb") as stream:
        child = subprocess.Popen(command, cwd=source, env=env, stdout=stream, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            code = child.wait(timeout=timeout_seconds)
        except subprocess.TimeoutExpired:
            timed_out = True
            os.killpg(child.pid, signal.SIGKILL)
            code = child.wait()
    entry = {"name": name, "exitCode": code, "durationSeconds": round(time.monotonic() - started, 3), "timedOut": timed_out}
    summary["stages"].append(entry)
    save()
    print(json.dumps(entry), flush=True)
    return code


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-directory", required=True)
    parser.add_argument("--report-directory", required=True)
    parser.add_argument("--source-commit", required=True)
    args = parser.parse_args()
    reports = work = short_tmp = None
    summary = {"schemaVersion": 1, "sourceCommit": None, "platform": "Ubuntu 24.04 GitHub-hosted Linux x64 runner", "status": "running", "stages": [], "environment": {}, "integrity": {}, "tests": {"state": "not_created"}, "python": {"expected": 9, "state": "not_run"}, "cleanup": {}, "limitations": LIMITATIONS}
    source = selected = before = working = runtime = runtime_root = runtime_before = dependencies_before = None
    try:
        if not re.fullmatch(r"[0-9a-f]{40}", args.source_commit):
            fail("TZ_LINUX_COMMIT")
        summary["sourceCommit"] = args.source_commit
        if sys.platform != "linux" or platform.machine() != "x86_64" or os.getuid() == 0 or os.environ.get("GITHUB_ACTIONS") != "true":
            fail("TZ_LINUX_RUNNER")
        runner_temp = Path(os.environ["RUNNER_TEMP"])
        plain_parents(runner_temp)
        report_path = Path(args.report_directory)
        if report_path != runner_temp / "tongzhou-linux-safe-reports":
            fail("TZ_LINUX_PATH")
        report_path.mkdir(mode=0o700)
        reports = report_path
        source = Path(args.source_directory)
        plain_parents(source)
        if source != Path(os.environ["GITHUB_WORKSPACE"]):
            fail("TZ_LINUX_PATH")
        if subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source, text=True).strip() != args.source_commit:
            fail("TZ_LINUX_COMMIT")
        selected = source_paths(source)
        before = source_snapshot(source, selected)
        summary["integrity"].update(sourceFiles=before["files"], sourceSha256Before=before["sha256"])
        work = Path(tempfile.mkdtemp(prefix="tongzhou-linux-", dir=runner_temp))
        short_tmp = Path(tempfile.mkdtemp(prefix="tzlv-", dir="/tmp"))
        working = work / "同舟 Linux 验证 源码"
        working.mkdir(mode=0o700)
        for entry in before["entries"]:
            destination = working / entry["path"]
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source / entry["path"], destination)
            destination.chmod(entry["mode"])
        if source_snapshot(working, selected)["sha256"] != before["sha256"]:
            fail("TZ_LINUX_SOURCE")
        summary["integrity"]["sourceCopyMatchesCheckout"] = True
        original_node = Path(shutil.which("node") or "").resolve(strict=True)
        plain_parents(original_node.parent)
        if original_node.name != "node" or original_node.parent.name != "bin" or original_node.is_symlink() or not original_node.is_file() or file_hash(original_node) != NODE_SHA256:
            fail("TZ_LINUX_RUNTIME")
        runtime_root = original_node.parent.parent
        runtime_before = tree_snapshot(runtime_root)
        if tree_snapshot(runtime_root / "lib/node_modules/npm", npm=True)["sha256"] != NPM_TREE_SHA256:
            fail("TZ_LINUX_RUNTIME")
        # Preserve the whole official tree, including adjacent npm and internal bin links.
        runtime = short_tmp / "runtime"
        shutil.copytree(runtime_root, runtime, symlinks=True)
        if tree_snapshot(runtime)["sha256"] != runtime_before["sha256"]:
            fail("TZ_LINUX_RUNTIME")
        node = runtime / "bin/node"
        summary["environment"] = {"nodeVersion": NODE_VERSION, "nodeExecutableSha256": NODE_SHA256, "officialNpmTreeSha256": NPM_TREE_SHA256, "architecture": "x86_64", "pythonVersion": platform.python_version()}
        summary["integrity"]["runtimeSha256Before"] = runtime_before["sha256"]
        logs = work / "private-logs"
        logs.mkdir(mode=0o700)
        for filename in ("empty-user.npmrc", "empty-global.npmrc"):
            (work / filename).write_text("")
        env = {"PATH": str(runtime / "bin") + ":/usr/bin:/bin", "HOME": str(work), "USERPROFILE": str(work), "TMPDIR": str(short_tmp), "TMP": str(short_tmp), "TEMP": str(short_tmp), "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8", "CI": "true", "NODE_NO_WARNINGS": "1", "PYTHONDONTWRITEBYTECODE": "1", "npm_config_userconfig": str(work / "empty-user.npmrc"), "npm_config_globalconfig": str(work / "empty-global.npmrc"), "npm_config_cache": str(work / "npm-cache"), "npm_config_registry": "https://registry.npmjs.org", "npm_config_ignore_scripts": "true", "npm_config_audit": "false", "npm_config_fund": "false"}
        env.update(RELAY_TEST_MODE="1", RELAY_DATA_DIR=str(work / "synthetic-server-data"))
        summary["environment"]["serverEntrySimulated"] = True
        probe = subprocess.run([str(node), "--version"], env=env, capture_output=True, text=True, timeout=10)
        if probe.returncode != 0 or probe.stdout.strip() != NODE_VERSION:
            fail("TZ_LINUX_RUNTIME")
        selftest = subprocess.run([sys.executable, "-B", str(working / "scripts/validation/linux-report-selftest.py")],
                                  cwd=working, env=env, capture_output=True, timeout=30)
        (logs / "maintenance-selftest.log").write_bytes(selftest.stdout + selftest.stderr)
        try:
            selftest_result = json.loads(selftest.stdout)
            assert set(selftest_result) == {"tests", "success"} and selftest_result["tests"] == 6
            assert selftest_result["success"] is True and selftest.returncode == 0
        except (ValueError, AssertionError):
            fail("TZ_LINUX_REPORT_SELFTEST")
        summary["maintenanceSelftest"] = {"tests": 6, "state": "passed"}
        def save():
            write_safe_file(reports, "summary.json", json.dumps(summary, indent=2).encode())
        def intact():
            if source_snapshot(working, selected)["sha256"] != before["sha256"] or tree_snapshot(runtime)["sha256"] != runtime_before["sha256"]:
                fail("TZ_LINUX_INTEGRITY")
            if dependencies_before and tree_snapshot(working / "node_modules", workspace_links(working))["sha256"] != dependencies_before["sha256"]:
                fail("TZ_LINUX_INTEGRITY")
        save()
        npm = runtime / "lib/node_modules/npm/bin/npm-cli.js"
        if invoke_stage("npm-ci-independent-copy", [str(node), str(npm), "ci", "--ignore-scripts", "--include=dev", "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org", "--cache=" + str(work / "npm-cache")], working, env, logs, 600, summary, save):
            fail("TZ_LINUX_NPM_CI")
        dependencies_before = tree_snapshot(working / "node_modules", workspace_links(working))
        summary["integrity"].update(dependencyEntries=dependencies_before["entries"], dependencySha256Before=dependencies_before["sha256"])
        commands = [
            ("typecheck", [str(node), "node_modules/typescript/bin/tsc", "--noEmit"], 180),
            ("independent-production-build", [str(node), "node_modules/vite/bin/vite.js", "build", "--config", "apps/web/vite.config.ts", "--configLoader", "runner"], 180),
            ("full-vitest", [str(node), "node_modules/vitest/vitest.mjs", "run", "--configLoader", "runner", "--no-cache", "--maxWorkers=1", "--reporter=json", "--outputFile=" + str(work / "private-vitest.json")], 900),
            ("python-nine", ["/usr/bin/python3", "-B", "-m", "unittest", "discover", "-s", "tests", "-p", "*_test.py"], 60),
        ]
        for name, command, timeout_seconds in commands:
            intact()
            code = invoke_stage(name, command, working, env, logs, timeout_seconds, summary, save)
            if name == "full-vitest" and (work / "private-vitest.json").exists():
                try:
                    safe = safe_test_report(work / "private-vitest.json", working, set(selected))
                    write_safe_tests(reports, args.source_commit, safe)
                    summary["tests"] = {"state": "available" if safe["countsConsistent"] else "diagnostic",
                                        **{x: safe[x] for x in ("passed", "failed", "skipped", "countsConsistent", "reportedCounts", "reportedStatusCounts", "unfinishedCases", "diagnosticReason")},
                                        "suiteFailures": len(safe["suiteFailures"])}
                except Exception as error:
                    code = error.code if isinstance(error, ValidationFailure) and error.code in REPORT_REASON_CODES else "TZ_LINUX_REPORT_SCHEMA"
                    summary["tests"] = {"state": "invalid", "diagnosticCode": code, "diagnosticReason": REPORT_REASON_CODES[code]}
            elif name == "python-nine":
                output = (logs / "python-nine.log").read_text()
                count = re.search(r"^Ran (\d+) tests? in ", output, re.M)
                summary["python"] = {"expected": 9, "tests": int(count[1]) if count else None, "state": "passed" if code == 0 and count and int(count[1]) == 9 and re.search(r"^OK$", output, re.M) else "failed"}
        intact()
        summary["status"] = "passed" if regression_succeeded(summary["stages"], summary["tests"], summary["python"]) else "failed"
        if summary["status"] != "passed":
            summary["failureCode"] = summary["tests"]["diagnosticCode"] if summary["tests"]["state"] == "invalid" else "TZ_LINUX_REPORT_COUNTS" if summary["tests"]["state"] == "diagnostic" else "TZ_LINUX_TEST_STARTUP" if summary["tests"]["state"] == "not_created" else "TZ_LINUX_REGRESSION"
    except ValidationFailure as error:
        summary.update(status="failed", failureCode=error.code)
    except Exception:
        # Never publish raw exception text, command output, user paths or inputs.
        summary.update(status="failed", failureCode="TZ_LINUX_INTERNAL")
    finally:
        try:
            if source and selected and before:
                after = source_snapshot(source, selected)
                summary["integrity"].update(sourceSha256After=after["sha256"], checkoutUnchanged=after["sha256"] == before["sha256"])
                if not summary["integrity"]["checkoutUnchanged"]:
                    summary.update(status="failed", failureCode="TZ_LINUX_INTEGRITY")
            if working and selected and before:
                after = source_snapshot(working, selected)
                summary["integrity"].update(sourceCopySha256After=after["sha256"], sourceCopyUnchanged=after["sha256"] == before["sha256"])
                if not summary["integrity"]["sourceCopyUnchanged"]:
                    summary.update(status="failed", failureCode="TZ_LINUX_INTEGRITY")
            if runtime_root and runtime_before:
                after = tree_snapshot(runtime_root)
                summary["integrity"].update(runtimeSha256After=after["sha256"], originalRuntimeUnchanged=after["sha256"] == runtime_before["sha256"])
                if not summary["integrity"]["originalRuntimeUnchanged"]:
                    summary.update(status="failed", failureCode="TZ_LINUX_INTEGRITY")
            if runtime and runtime_before:
                after = tree_snapshot(runtime)
                summary["integrity"].update(runtimeCopySha256After=after["sha256"], runtimeCopyUnchanged=after["sha256"] == runtime_before["sha256"])
                if not summary["integrity"]["runtimeCopyUnchanged"]:
                    summary.update(status="failed", failureCode="TZ_LINUX_INTEGRITY")
            if dependencies_before:
                after = tree_snapshot(working / "node_modules", workspace_links(working))
                summary["integrity"].update(dependencySha256After=after["sha256"], dependenciesUnchanged=after["sha256"] == dependencies_before["sha256"])
                if not summary["integrity"]["dependenciesUnchanged"]:
                    summary.update(status="failed", failureCode="TZ_LINUX_INTEGRITY")
        except Exception:
            summary.update(status="failed", failureCode="TZ_LINUX_INTEGRITY")
        for key, directory, prefix in (("privateWorkRemoved", work, "tongzhou-linux-"), ("shortTemporaryDirectoryRemoved", short_tmp, "tzlv-")):
            if directory:
                try:
                    if directory.is_symlink() or not directory.name.startswith(prefix) or directory.stat().st_uid != os.getuid():
                        fail("TZ_LINUX_CLEANUP")
                    shutil.rmtree(directory)
                    summary["cleanup"][key] = not directory.exists()
                except Exception:
                    summary.update(status="failed", failureCode="TZ_LINUX_CLEANUP")
        if reports and reports.is_dir() and not reports.is_symlink():
            try:
                write_safe_file(reports, "summary.json", json.dumps(summary, indent=2).encode())
            except Exception:
                summary.update(status="failed", failureCode="TZ_LINUX_REPORT")
        print(json.dumps({"status": summary["status"], "failureCode": summary.get("failureCode"), "testCounts": summary["tests"], "python": summary["python"]}), flush=True)
    return 0 if summary["status"] == "passed" else 1


if __name__ == "__main__":
    os.umask(0o077)
    sys.exit(main())
