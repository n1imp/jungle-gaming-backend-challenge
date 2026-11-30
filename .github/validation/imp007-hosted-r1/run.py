"""One fail-closed hosted validation pass. Invoke only from the reviewed workflow."""

import hashlib
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

BASE = "6479549814c2149bd49454fb8e5f03ddfff8ff3e"
CANDIDATE = "5928db5f9e7421852f48a7ef355939407b31fd8e"
CANDIDATE_TREE = "2bba1a7ffcf3eb679de353658873cdfc81324cb6"
ORIGINAL = "99352b18d925a380277cf20512be9556fc1c2e84"
SAMPLER = "aa7443c896fb72da00d293dba3bdb26a7d530b99368f9e4389562c083ae4c25a"
LOCK = "b447a2201157c1512320a43cfe954a9fc0f1cb1d32678eae5038f20f54f8607b"
BUN_ARCHIVE = "94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb"
BUN_URL = "https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-x64.zip"
IMAGES = (
    "postgres@sha256:57c72fd2a128e416c7fcc499958864df5301e940bca0a56f58fddf30ffc07777",
    "localstack/localstack@sha256:8c9756bddc44625cd6e890f5e4bcc29b045eebe108b268482b848f4f832ec153",
)
DOCKER = ["docker", "--context", "default"]
SOCKET = Path("/var/run/docker.sock")
REPORT_LIMIT = 1024 * 1024
LOG_LIMIT = 4 * 1024 * 1024
VALIDATION_PATHS = {
    ".github/workflows/imp007-hosted-validation-r1.yml",
    ".github/validation/imp007-hosted-r1/run.py",
    ".github/validation/imp007-hosted-r1/clock.py",
}
MESSAGING = (
    "R2-RECOVERY R2-HEARTBEAT TECH-D01 INBOX CONSUMERS C8 ACK-FAILURE "
    "OUTAGE CROSS PUBLISHERS REARM CLAIM SEND-MARK"
).split()
RUNTIME_MARKERS = (
    "A01 ready roles, independent sessions",
    "A03/A04/A05/A07 staged consumer commit, no precommit effect, drain, uncertainty and independent durable oracle verified",
    "A02 independent PostgreSQL and SQS loss/return and startup liveness/readiness verified",
    "A05/A06 exact C2, SQL retries, mismatch, poison, uncertainty, fenced update and independent shared-gauge oracles verified",
    "A01–A07 local runtime acceptance completed",
)


class GateError(Exception):
    pass


def require(condition, gate):
    if not condition:
        raise GateError(gate)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def check_candidate(root, status):
    def git(*args):
        return subprocess.check_output(
            ["git", "-C", str(root), *args], text=True, stderr=subprocess.PIPE, timeout=10
        ).strip()

    require(git("rev-parse", "HEAD") == CANDIDATE, "candidate-head")
    require(git("rev-parse", "HEAD^{tree}") == CANDIDATE_TREE, "candidate-tree")
    require(digest(root / "bun.lock") == LOCK, "candidate-lock")
    if status:
        require(not git("status", "--porcelain", "--untracked-files=all"), "candidate-clean")


class Validation:
    def __init__(self, validation, candidate, evidence, scratch):
        self.validation = validation
        self.candidate = candidate
        self.evidence = evidence
        self.scratch = scratch
        self.env = os.environ.copy()
        self.report = {"candidate": CANDIDATE, "candidate_tree": CANDIDATE_TREE,
                       "base": BASE, "result": "FAIL", "commands": [], "phases": []}
        self.baseline = None
        self.candidate_verified = False
        self.previous_sample = None

    def command(self, label, args, timeout=15):
        entry = {"label": label, "argv": args, "exit": None}
        self.report["commands"].append(entry)
        try:
            result = subprocess.run(args, cwd=self.candidate, env=self.env, stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT, timeout=timeout, check=False)
        except subprocess.TimeoutExpired as error:
            entry["timeout"] = True
            raw = error.output or b""
            entry["sha256"] = hashlib.sha256(raw).hexdigest()
            entry["bytes"] = len(raw)
            raise GateError(label + "-timeout") from None
        entry.update(exit=result.returncode, sha256=hashlib.sha256(result.stdout).hexdigest(), bytes=len(result.stdout))
        require(result.returncode == 0, label)
        return result.stdout.decode("utf-8", "replace").strip()

    def verify_identity(self):
        check_candidate(self.candidate, status=True)
        self.candidate_verified = True
        git = ["git", "-C", str(self.validation)]
        sha = self.command("validation-head", git + ["rev-parse", "HEAD"])
        require(sha == self.env["GITHUB_SHA"], "unexpected-validation-head")
        self.report["validation_head"] = sha
        self.report["validation_tree"] = self.command("validation-tree", git + ["rev-parse", "HEAD^{tree}"])
        require(self.command("validation-parent", git + ["rev-parse", "HEAD^"]) == CANDIDATE, "validation-parent")
        paths = self.command("validation-diff", git + ["diff", "--name-status", "HEAD^", "HEAD"])
        require(set(paths.splitlines()) == {"A\t" + path for path in VALIDATION_PATHS}, "validation-paths")
        require(not self.command("validation-clean", git + ["status", "--porcelain", "--untracked-files=all"]),
                "validation-clean")
        for ref in (ORIGINAL, BASE):
            self.command("candidate-ancestor", ["git", "merge-base", "--is-ancestor", ref, CANDIDATE])

    def native_docker(self, label):
        endpoint = self.command(label + "-socket", DOCKER + [
            "context", "inspect", "default", "--format", "{{.Endpoints.docker.Host}}"
        ])
        require(endpoint == "unix:///var/run/docker.sock" and SOCKET.is_socket(), "native-socket")
        version = self.command(label + "-version", DOCKER + [
            "version", "--format", "{{.Client.Os}} {{.Client.Version}} {{.Server.Os}} {{.Server.Version}}"
        ])
        compose = self.command(label + "-compose", DOCKER + ["compose", "version", "--short"])
        safe = lambda value: value if re.fullmatch(r"[a-zA-Z0-9. +_-]{1,100}", value) else "unrecognized"
        self.report.setdefault("docker", {})[label] = {"version": safe(version), "compose": safe(compose)}
        require(version == "linux 29.6.1 linux 29.6.1" and compose == "5.3.0", "docker-equivalence")

    def inventory(self, label):
        return {
            kind: set(self.command(label + "-" + kind, DOCKER + [kind, "ls", *options]).splitlines())
            for kind, options in (
                ("container", ["-aq", "--no-trunc"]),
                ("network", ["-q", "--no-trunc"]),
                ("volume", ["-q"]),
            )
        }

    def prepare(self):
        require(os.uname().sysname == "Linux" and os.uname().machine == "x86_64", "host-architecture")
        release = Path("/etc/os-release").read_text()
        require(re.search(r'^ID="?ubuntu"?$', release, re.M)
                and re.search(r'^VERSION_ID="?24\.04"?$', release, re.M), "host-release")
        require(not Path("/.dockerenv").exists() and not Path("/run/.containerenv").exists(), "host-not-container")
        require(not any(self.env.get(k) for k in (
            "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH", "COMPOSE_FILE", "COMPOSE_PROJECT_NAME",
            "JUNGLE_DB_RUNTIME_URL", "JUNGLE_DB_MIGRATION_URL", "JUNGLE_SQS_ENDPOINT",
        )), "host-overrides")
        for item in ("/proc/meminfo", "/proc/pressure/cpu", "/proc/pressure/io", "/proc/pressure/memory"):
            require(os.access(item, os.R_OK), "host-observability")
        self.report["host"] = {
            "os": "ubuntu-24.04", "arch": "x64", "affinity_cpus": len(os.sched_getaffinity(0)),
            "disk_free_bytes": shutil.disk_usage(self.scratch).free,
        }
        for key in ("ImageOS", "ImageVersion"):
            value = self.env.get(key, "")
            if re.fullmatch(r"[a-zA-Z0-9._-]{1,80}", value):
                self.report["host"][key] = value
        self.native_docker("host")
        self.baseline = self.inventory("before")
        require(not self.baseline["container"], "competing-containers")

        archive = self.scratch / "bun-linux-x64.zip"
        self.command("acquire-bun", ["curl", "--fail", "--silent", "--show-error", "--location",
                     "--proto", "=https", "--proto-redir", "=https", "--max-time", "120", "--max-filesize", "51336055",
                     "--output", str(archive), BUN_URL], timeout=125)
        require(archive.stat().st_size == 51336055 and digest(archive) == BUN_ARCHIVE, "bun-archive")
        tool = self.scratch / "bun"
        with zipfile.ZipFile(archive) as source, source.open("bun-linux-x64/bun") as binary, tool.open("xb") as target:
            shutil.copyfileobj(binary, target)
        tool.chmod(stat.S_IRUSR | stat.S_IWUSR | stat.S_IXUSR)
        self.env["PATH"] = str(self.scratch) + os.pathsep + self.env["PATH"]
        require(self.command("bun-version", ["bun", "--version"]) == "1.4.5", "bun-version")
        self.report["bun"] = {"version": "1.4.5", "archive_sha256": BUN_ARCHIVE, "binary_sha256": digest(tool)}

        for image in IMAGES:
            self.command("acquire-image", DOCKER + ["pull", "--platform", "linux/amd64", image], timeout=240)
            info = self.command("pinned-image", DOCKER + [
                "image", "inspect", image, "--format", "{{.Os}} {{.Architecture}} {{json .RepoDigests}}"
            ])
            os_name, arch, refs = info.split(maxsplit=2)
            name, sha = image.split("@", 1)
            canonical = name if "/" in name else "library/" + name
            approved_refs = {image, canonical + "@" + sha, "docker.io/" + canonical + "@" + sha}
            require((os_name, arch) == ("linux", "amd64")
                    and approved_refs.intersection(json.loads(refs)), "image-provenance")
        self.report["images"] = list(IMAGES)

    def preflight(self):
        sampler = Path(__file__).with_name("clock.py")
        require(digest(sampler) == SAMPLER, "sampler-sha256")
        self.report["sampler_sha256"] = SAMPLER
        require(self.inventory("preflight") == self.baseline, "preflight-inventory")
        self.native_docker("before-preflight")
        self.command("val-r5", ["python3", "-B", str(sampler), str(self.scratch / "preflight.jsonl")], timeout=180)
        self.native_docker("after-preflight")
        require(self.inventory("post-preflight") == self.baseline, "post-preflight-inventory")

    def phase(self, clock, name, args):
        # Raw output stays on this ephemeral VM. Archive only recognized markers, statuses and hashes.
        raw_path = self.scratch / (name + ".raw")
        phase = {"name": name, "argv": args, "exit": None}
        self.report["phases"].append(phase)
        with raw_path.open("xb") as raw, (self.scratch / "during.jsonl").open("a", buffering=1) as output:
            child = subprocess.Popen(args, cwd=self.candidate, env=self.env, stdout=raw, stderr=subprocess.STDOUT,
                                     start_new_session=True)
            try:
                while True:
                    row = clock.sample()
                    issues = clock.check(row, self.previous_sample)
                    self.previous_sample = row
                    clock_issues = [value for value in issues if value.startswith(("gap", "bracket", "offset"))]
                    if not SOCKET.is_socket():
                        clock_issues.append("native Docker socket unavailable")
                    print(json.dumps(dict(row, phase=name, issues=issues, environment_stop=clock_issues)), file=output)
                    require(not clock_issues, "runtime-environment")
                    try:
                        child.wait(timeout=2)
                        break
                    except subprocess.TimeoutExpired:
                        continue
            finally:
                if child.poll() is None:
                    try:
                        os.killpg(child.pid, signal.SIGTERM)
                    except ProcessLookupError:
                        pass
                    try:
                        child.wait(timeout=60)
                    except subprocess.TimeoutExpired:
                        try:
                            os.killpg(child.pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                        child.wait()
                phase.update(exit=child.returncode, sha256=digest(raw_path), bytes=raw_path.stat().st_size)
        require(phase["bytes"] <= LOG_LIMIT, name + "-log-limit")
        log = raw_path.read_text(errors="replace")
        if name in ("unit-original", "unit-integrated", "unit-runtime", "postgres"):
            phase["bun_summary"] = re.findall(r"^ *([0-9]+ (?:pass|fail|expect\(\) calls)) *$", log, re.M)[:6]
        if name == "runtime":
            phase["observed_markers"] = [marker for marker in RUNTIME_MARKERS if marker in log]
        require(phase["exit"] == 0, name)
        return phase, log

    def suite(self):
        import clock

        tests = {}
        for name, ref, count in (("unit-original", ORIGINAL, 6), ("unit-integrated", BASE, 20)):
            listed = self.command(name + "-files", ["git", "ls-tree", "-r", "--name-only", ref, "--", "tests/unit"])
            tests[name] = [path for path in listed.splitlines() if path.endswith(".test.ts")]
            require(len(tests[name]) == count, name + "-selection")
        self.phase(clock, "frozen-install", ["bun", "install", "--frozen-lockfile"])
        require(digest(self.candidate / "bun.lock") == LOCK, "lock-after-install")
        package = json.loads((self.candidate / "package.json").read_text())
        installed = {}
        for name, version in (package["dependencies"] | package["devDependencies"]).items():
            manifest = self.candidate / "node_modules" / name / "package.json"
            require(json.loads(manifest.read_text())["version"] == version, "installed-package-version")
            installed[name] = version
        self.report["direct_dependencies"] = installed
        self.phase(clock, "typecheck", ["bun", "run", "typecheck"])

        for name, count, assertions in (("unit-original", 84, 435), ("unit-integrated", 177, 692), ("unit-runtime", 2, 11)):
            args = tests[name] if name in tests else ["tests/unit/runtime-operations.test.ts"]
            stage, log = self.phase(clock, name, ["bun", "test", *args])
            check_counts(log, count, assertions)
            stage.update(passed=count, assertions=assertions)

        stage, log = self.phase(clock, "postgres", ["bash", "tests/integration/run-postgres.sh"])
        check_counts(log, 116, 1390)
        migrations = re.findall(r"^Product tables after migration: (\d+)$", log, re.M)
        require(migrations == ["7", "0", "7"] and "PostgreSQL) 16.14" in log
                and "No remaining containers, volumes or networks for jungle-imp-002-" in log, "postgres-evidence")
        stage.update(passed=116, assertions=1390, migrations=migrations, cleanup=True)

        stage, log = self.phase(clock, "messaging", ["bash", "tests/integration/messaging/run-aggregate.sh"])
        observed = re.findall(r"^Aggregate phase (\S+) exit 0$", log, re.M)
        redelivery = re.search(r"^PASS TECH-D01 .*natural source FIFO redelivery and independent SQL (\d+) ms$", log, re.M)
        require(observed == MESSAGING and redelivery and "Aggregate exit 0" in log
                and len(re.findall(r"^Owned cleanup verified for jungle-imp-006-", log, re.M)) == 13
                and re.findall(r"^Product tables (\d+) \(expected \d+\)$", log, re.M) == ["7", "0", "7"] * 13
                and "LocalStack 4.8.1" in log, "messaging-evidence")
        stage.update(phases=observed, tech_d01_redelivery_ms=int(redelivery[1]), cleanup=True)

        stage, log = self.phase(clock, "runtime", ["bun", "run", "test:runtime"])
        require(all(marker in log for marker in RUNTIME_MARKERS)
                and "Owned cleanup verified for jungle-imp-007-" in log, "runtime-evidence")
        stage.update(verified_markers=list(RUNTIME_MARKERS), cleanup=True)

    def finalize(self):
        try:
            if self.baseline is not None:
                after = self.inventory("after")
                diff = {kind: {"added": len(after[kind] - values), "missing": len(values - after[kind])}
                        for kind, values in self.baseline.items()}
                self.report["docker_inventory_delta"] = diff
                require(after == self.baseline, "owned-cleanup")
        finally:
            if self.candidate_verified:
                check_candidate(self.candidate, status=True)

    def save(self):
        admitted = [self.scratch / name for name in ("preflight.jsonl", "during.jsonl")
                    if (self.scratch / name).is_file()]
        self.report["clock_artifacts"] = {
            path.name: {"bytes": path.stat().st_size, "sha256": digest(path)} for path in admitted
        }
        report = json.dumps(self.report, indent=2) + "\n"
        if len(report.encode("utf-8")) + sum(p.stat().st_size for p in admitted) > REPORT_LIMIT:
            self.report.update(result="FAIL", artifact_status="artifact-size")
            report = json.dumps(self.report, indent=2) + "\n"
        else:
            for path in admitted:
                shutil.copyfile(path, self.evidence / path.name)
        (self.evidence / "result.json").write_text(report, encoding="utf-8")


def check_counts(log, count, assertions):
    lines = (rf"^\s*{count} pass\s*$", r"^\s*0 fail\s*$", rf"^\s*{assertions} expect\(\) calls\s*$")
    require(all(re.search(line, log, re.M) for line in lines), "test-evidence-counts")


def main():
    require(os.environ.get("GITHUB_ACTIONS") == "true"
            and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
            and os.environ.get("GITHUB_REPOSITORY") == "n1imp/jungle-gaming-backend-challenge"
            and os.environ.get("GITHUB_REF") == "refs/heads/validation/imp-007-hosted-r1"
            and os.environ.get("GITHUB_RUN_ATTEMPT") == "1", "hosted-workflow-only")
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    require(os.environ.get("GITHUB_EVENT_NAME") == "push" and event.get("created") is True
            and event.get("deleted") is False and event.get("forced") is False
            and event.get("before") == "0" * 40 and event.get("after") == os.environ.get("GITHUB_SHA")
            and event.get("repository", {}).get("private") is True, "validation-branch-creation")
    os.umask(0o077)
    validation, candidate, evidence = map(lambda p: Path(p).resolve(), sys.argv[1:])
    evidence.mkdir(mode=0o700, exist_ok=False)
    with tempfile.TemporaryDirectory(prefix="imp007-raw-", dir=os.environ["RUNNER_TEMP"]) as directory:
        harness = Validation(validation, candidate, evidence, Path(directory))
        try:
            harness.verify_identity()
            harness.prepare()
            harness.preflight()
            harness.suite()
        except Exception as error:
            harness.report["stop"] = str(error) if isinstance(error, GateError) else type(error).__name__
        try:
            harness.finalize()
        except Exception as error:
            harness.report["finalization"] = str(error) if isinstance(error, GateError) else type(error).__name__
        if not any(field in harness.report for field in ("stop", "finalization")):
            harness.report["result"] = "PASS"
        harness.save()
        status = next((harness.report[key] for key in ("stop", "finalization", "artifact_status")
                       if key in harness.report), "complete")
        print(harness.report["result"], status, flush=True)
        return 0 if harness.report["result"] == "PASS" else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except GateError as error:
        sys.exit("FAIL " + str(error))
