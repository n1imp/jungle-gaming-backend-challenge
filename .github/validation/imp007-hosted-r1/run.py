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
import time
import zipfile
from pathlib import Path

BASE = "6479549814c2149bd49454fb8e5f03ddfff8ff3e"
CANDIDATE = "5928db5f9e7421852f48a7ef355939407b31fd8e"
CANDIDATE_TREE = "2bba1a7ffcf3eb679de353658873cdfc81324cb6"
PREPARATION = "07339fb72e6316c1a98bcf0533c05415915c443e"
PREPARATION_TREE = "4bbf767208dc6cb7cc28c6a23f67acb373b43926"
R1_VALIDATION = "a9d8c4e19e6b5de773718aff4b2d43a53e5d6f89"
R1_VALIDATION_TREE = "32b3d9783b13f6d2fbb5a93bccc489f56b237ed7"
R2_VALIDATION = "ea4c44d19126e4ae3992dee9639dc15c81c74389"
R2_VALIDATION_TREE = "481ed8cc25c25cd2a92687e10606d3c8e4d0473c"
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
DOCKER_TUPLES = {("28.0.4", "28.0.4", "2.38.2"), ("29.6.1", "29.6.1", "5.3.0")}
SOCKET = Path("/var/run/docker.sock")
REPORT_LIMIT = 1024 * 1024
LOG_LIMIT = 4 * 1024 * 1024
SETTLING_SECONDS = 180
VALIDATION_PATHS = {
    ".github/workflows/imp007-hosted-validation-r1.yml",
    ".github/validation/imp007-hosted-r1/run.py",
    ".github/validation/imp007-hosted-r1/clock.py",
}
REVISION_PATHS = VALIDATION_PATHS - {".github/validation/imp007-hosted-r1/clock.py"}
# Inventory from run-postgres.sh, messaging/run.sh, runtime/run.sh, local-runtime.sh,
# messaging/recovery-checks.ts and runtime/support.ts at CANDIDATE.
DOCKER_CAPABILITIES = (
    ("compose", "--project-name --file -f"),
    ("compose config", "--quiet --format"),
    ("compose up", "-d --wait --wait-timeout --pull"),
    ("compose ps", "-q"),
    ("compose port", ""),
    ("compose exec", "-T"),
    ("compose down", "--volumes"),
    ("ps", "-a -q --filter"),
    ("container ls", "-a -q --filter --format"),
    ("network ls", "-q --filter --format"),
    ("volume ls", "-q --filter --format"),
    ("inspect", "--format"),
    ("pause", ""),
    ("unpause", ""),
    ("start", ""),
    ("stop", "--timeout"),
    ("pull", "--platform"),
    ("image inspect", "--format"),
)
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
RUNTIME_CRITERIA = (
    ("IMP7-A01",),
    ("IMP7-A03", "IMP7-A04", "IMP7-A05", "IMP7-A07"),
    ("IMP7-A02",),
    ("IMP7-A05", "IMP7-A06"),
    tuple(f"IMP7-A{i:02}" for i in range(1, 8)),
)
ROLES = ("api", "sqs-consumer", "reference-worker", "outbox-publisher")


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
        self.docker_tuple = None
        self.candidate_verified = False
        self.source_paths = set()
        self.previous_sample = None

    def recorded_args(self, args):
        roots = ((self.scratch, "$SCRATCH"), (self.candidate, "$CANDIDATE"), (self.validation, "$VALIDATION"))
        recorded = []
        for arg in args:
            for root, label in roots:
                if arg == str(root) or arg.startswith(str(root) + "/"):
                    arg = label + arg[len(str(root)):]
                    break
            recorded.append(arg)
        return recorded

    def command(self, label, args, timeout=15, *, expected_exit=0):
        entry = {"label": label, "argv": self.recorded_args(args), "exit": None}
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
        require(result.returncode == expected_exit, label)
        return result.stdout.decode("utf-8", "replace").strip()

    def verify_identity(self):
        check_candidate(self.candidate, status=True)
        self.candidate_verified = True
        git = ["git", "-C", str(self.validation)]
        sha = self.command("validation-head", git + ["rev-parse", "HEAD"])
        require(sha == self.env["GITHUB_SHA"], "unexpected-validation-head")
        self.report["validation_head"] = sha
        self.report["validation_tree"] = self.command("validation-tree", git + ["rev-parse", "HEAD^{tree}"])
        require(self.command("validation-parent", git + ["rev-list", "--parents", "-n", "1", "HEAD"]).split()
                == [sha, R2_VALIDATION], "validation-parent")
        for label, revision, tree, parent in (
            ("r2-validation", R2_VALIDATION, R2_VALIDATION_TREE, R1_VALIDATION),
            ("r1-validation", R1_VALIDATION, R1_VALIDATION_TREE, PREPARATION),
            ("preparation", PREPARATION, PREPARATION_TREE, CANDIDATE),
        ):
            require(self.command(label + "-tree", git + ["rev-parse", revision + "^{tree}"]) == tree,
                    label + "-tree")
            require(self.command(label + "-parent", git + ["rev-list", "--parents", "-n", "1", revision]).split()
                    == [revision, parent], label + "-parent")
        for label, before, after, expected in (
            ("preparation-paths", CANDIDATE, PREPARATION, {"A\t" + path for path in VALIDATION_PATHS}),
            ("r1-revision-paths", PREPARATION, R1_VALIDATION, {"M\t" + path for path in REVISION_PATHS}),
            ("r2-revision-paths", R1_VALIDATION, R2_VALIDATION, {"M\t" + path for path in REVISION_PATHS}),
            ("revision-paths", R2_VALIDATION, "HEAD", {"M\t" + path for path in REVISION_PATHS}),
            ("validation-paths", CANDIDATE, "HEAD", {"A\t" + path for path in VALIDATION_PATHS}),
        ):
            paths = self.command(label + "-diff", git + ["diff", "--name-status", before, after])
            require(set(paths.splitlines()) == expected, label)
        require(not self.command("validation-clean", git + ["status", "--porcelain", "--untracked-files=all"]),
                "validation-clean")
        for ref in (ORIGINAL, BASE):
            self.command("candidate-ancestor", ["git", "merge-base", "--is-ancestor", ref, CANDIDATE])
        self.source_paths = set(self.command("candidate-source-paths", [
            "git", "ls-files", "--", "tests", "src",
        ]).splitlines())

    def native_docker(self, label):
        require(self.command(label + "-context", ["docker", "context", "show"]) == "default", "native-context")
        endpoint = self.command(label + "-socket", DOCKER + [
            "context", "inspect", "default", "--format", "{{.Endpoints.docker.Host}}"
        ])
        require(endpoint == "unix:///var/run/docker.sock" and SOCKET.is_socket(), "native-socket")
        version = self.command(label + "-version", DOCKER + [
            "version", "--format", "{{.Client.Os}} {{.Client.Version}} {{.Server.Os}} {{.Server.Version}}"
        ])
        compose = self.command(label + "-compose", DOCKER + ["compose", "version", "--short"]).removeprefix("v")
        safe = lambda value: value if re.fullmatch(r"[a-zA-Z0-9. +_-]{1,100}", value) else "unrecognized"
        self.report.setdefault("docker", {})[label] = {"version": safe(version), "compose": safe(compose)}
        parts = version.split()
        require(len(parts) == 4 and parts[0] == parts[2] == "linux", "docker-equivalence")
        observed = (parts[1], parts[3], compose)
        require(observed in DOCKER_TUPLES and self.docker_tuple in (None, observed), "docker-equivalence")
        self.docker_tuple = observed

    def docker_capabilities(self):
        # Use the runners' implicit default context after checking it matches DOCKER.
        self.report["docker_capabilities"] = capabilities = []
        for operation, flags in DOCKER_CAPABILITIES:
            help_text = self.command("help-" + operation.replace(" ", "-"),
                                     ["docker", *operation.split(), "--help"])
            for flag in flags.split():
                require(re.search(r"(?m)^\s+[^\n]*?(?<!\S)" + re.escape(flag) + r"(?=[\s,])", help_text),
                        "docker-capability-" + operation.replace(" ", "-") + "-" + flag.lstrip("-"))
            capabilities.append({"operation": operation, "flags": flags.split()})
            if operation == "stop":
                self.docker_stop_alias()

        # These commands exercise filtering and output formats without creating a project.
        label = "label=com.docker.compose.project=imp007-hosted-capability"
        for operation, template in (
            ("container", "{{.ID}} {{.Image}} {{.Names}}"),
            ("network", "{{.ID}} {{.Name}}"),
            ("volume", "{{.Name}}"),
        ):
            self.command("inventory-filter-" + operation, ["docker", operation, "ls", "--filter", label,
                                                           "--format", template])
        self.command("inventory-filter-ps", ["docker", "ps", "-aq", "--filter", label])

        init = self.candidate / "src/shared/infrastructure/persistence/setup/init-roles.sh"
        require(init.is_file() and os.access(init, os.R_OK), "postgres-init-bind-source")
        keys = ("JUNGLE_DB_ADMIN_PASSWORD", "JUNGLE_DB_MIGRATOR_PASSWORD", "JUNGLE_DB_RUNTIME_PASSWORD")
        saved = self.env
        self.env = saved | dict.fromkeys(keys, "0" * 48)
        try:
            for name, files, services in (
                ("postgres", ["--file", "compose.yaml"], ("postgres",)),
                ("postgres-sqs", ["-f", "compose.yaml", "-f", "tests/integration/messaging/compose.yaml"],
                 ("postgres", "localstack")),
            ):
                compose = ["docker", "compose", "--project-name", "imp007-hosted-capability", *files, "config"]
                self.command("compose-config-" + name, compose + ["--quiet"])
                model = json.loads(self.command("compose-model-" + name, compose + ["--format", "json"]))
                configured = model["services"]
                require(set(configured) == set(services), "compose-services-" + name)
                for service, image, port in zip(services, IMAGES[:len(services)], (5432, 4566)[:len(services)],
                                                strict=True):
                    require(configured[service]["image"] == image, "compose-image-config-" + service)
                    ports = configured[service]["ports"]
                    require(len(ports) == 1 and ports[0]["target"] == port and ports[0]["host_ip"] == "127.0.0.1"
                            and ports[0].get("published") in (None, "", "0"), "compose-loopback-" + service)
                require(any(volume.get("type") == "bind" and volume.get("source") == str(init)
                            and volume.get("target") == "/docker-entrypoint-initdb.d/01-jungle-roles.sh"
                            and volume.get("read_only") is True for volume in configured["postgres"]["volumes"]),
                        "compose-postgres-init-bind")
                self.report.setdefault("compose_models", []).append({
                    "name": name, "services": list(services), "dynamic_loopback": True, "readonly_init_bind": True,
                })
        finally:
            self.env = saved

    def docker_stop_alias(self):
        evidence = self.report["docker_stop_alias"] = {"documented_option": "--timeout"}
        # Cobra parses flags before handling help or validating container arguments.
        alias = self.command("docker-stop-alias-help", ["docker", "stop", "--time", "1", "--help"])
        evidence["deprecation_warning"] = "Flag --time has been deprecated, use --timeout instead" in alias.splitlines()
        evidence["stop_help"] = bool(re.search(r"(?m)^Usage:[ \t]+docker (?:container )?stop[ \t]+", alias))
        require(evidence["deprecation_warning"] and evidence["stop_help"], "docker-stop-alias-output")

        unknown = "--imp007-unknown-stop-option"
        control = self.command("docker-stop-unknown-option", ["docker", "stop", unknown, "1", "--help"],
                               expected_exit=125)
        evidence["unknown_option_rejected"] = f"unknown flag: {unknown}" in control.splitlines()
        require(evidence["unknown_option_rejected"], "docker-stop-unknown-option-output")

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
        self.docker_capabilities()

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

        self.report["images"] = images = []
        for image in IMAGES:
            self.command("acquire-image", DOCKER + ["pull", "--platform", "linux/amd64", image], timeout=240)
            info = self.command("pinned-image", DOCKER + [
                "image", "inspect", image, "--format", "{{.Os}} {{.Architecture}} {{.Id}} {{json .RepoDigests}}"
            ])
            os_name, arch, image_id, refs = info.split(maxsplit=3)
            name, sha = image.split("@", 1)
            canonical = name if "/" in name else "library/" + name
            approved_refs = {image, canonical + "@" + sha, "docker.io/" + canonical + "@" + sha}
            matched_refs = sorted(approved_refs.intersection(json.loads(refs)))
            require((os_name, arch) == ("linux", "amd64") and re.fullmatch(r"sha256:[a-f0-9]{64}", image_id)
                    and matched_refs, "image-provenance")
            images.append({"requested": image, "repo_digests": matched_refs, "id": image_id, "platform": "linux/amd64"})

    def settle(self):
        record = self.report["settling"] = {"duration_seconds": SETTLING_SECONDS, "complete": False}
        start = time.monotonic_ns()
        record["start_monotonic_ns"] = start
        try:
            time.sleep(SETTLING_SECONDS)
        finally:
            end = time.monotonic_ns()
            record.update(end_monotonic_ns=end, elapsed_ns=end - start)
        require(record["elapsed_ns"] >= SETTLING_SECONDS * 1_000_000_000, "settling-incomplete")
        record["complete"] = True

    def preflight(self):
        sampler = Path(__file__).with_name("clock.py")
        require(digest(sampler) == SAMPLER, "sampler-sha256")
        self.report["sampler_sha256"] = SAMPLER
        require(self.inventory("preflight") == self.baseline, "preflight-inventory")
        self.native_docker("before-preflight")
        self.settle()
        self.command("val-r5", ["python3", "-B", str(sampler), str(self.scratch / "preflight.jsonl")], timeout=180)
        self.native_docker("after-preflight")
        require(self.inventory("post-preflight") == self.baseline, "post-preflight-inventory")

    def phase(self, clock, name, args):
        # Keep raw output ephemeral, including when the environment monitor stops a phase.
        raw_path = self.scratch / (name + ".raw")
        criterion = "IMP7-A01–A07" if name == "runtime" else "IMP7-A08"
        phase = {"name": name, "criterion": criterion, "argv": self.recorded_args(args), "exit": None}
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
                with raw_path.open("rb") as captured:
                    if phase["bytes"] > LOG_LIMIT:
                        captured.seek(-LOG_LIMIT, os.SEEK_END)
                        captured.readline(LOG_LIMIT)  # Discard the partial first line.
                        phase["evidence_from_log_tail"] = True
                    log = captured.read(LOG_LIMIT).decode("utf-8", "replace")
                phase["evidence"] = phase_evidence(name, log)
                if phase["exit"] != 0:
                    phase["failure_excerpt"] = failure_excerpt(log, self.source_paths)
        require(phase["bytes"] <= LOG_LIMIT, name + "-log-limit")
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
            if len(report.encode("utf-8")) > REPORT_LIMIT:
                report = json.dumps({
                    "result": "FAIL", "artifact_status": "artifact-size", "candidate": CANDIDATE,
                    "validation_head": self.report.get("validation_head"),
                    "clock_artifacts": self.report["clock_artifacts"],
                }) + "\n"
        else:
            for path in admitted:
                shutil.copyfile(path, self.evidence / path.name)
        (self.evidence / "result.json").write_text(report, encoding="utf-8")


def phase_evidence(name, log):
    # Only emit fixed phrases, finite labels, tracked source locations and bounded numbers.
    evidence = {}
    if name in ("unit-original", "unit-integrated", "unit-runtime", "postgres"):
        evidence["bun_summary"] = re.findall(r"^ *([0-9]{1,8} (?:pass|fail|expect\(\) calls)) *$", log, re.M)[:6]
    if name == "postgres":
        evidence.update(
            table_counts=re.findall(r"^Product tables after migration: ([0-9]{1,6})$", log, re.M)[:3],
            invalid_auth_rules=re.findall(r"^Non-SCRAM or invalid authentication rules: ([0-9]{1,6})$", log, re.M)[:1],
            postgres_version_seen=bool(re.search(r"^postgres \(PostgreSQL\) 16\.14(?:\s|$)", log, re.M)),
            cleanup="verified" if "No remaining containers, volumes or networks for jungle-imp-002-" in log
            else "incomplete" if "Resource cleanup incomplete:" in log else "unobserved",
        )
    if name == "messaging":
        phase_ids = "|".join(MESSAGING)
        blocks = re.split(r"^Aggregate phase (" + phase_ids + r") start$", log, maxsplit=len(MESSAGING), flags=re.M)
        evidence["aggregate"] = []
        for phase_id, block in zip(blocks[1::2], blocks[2::2], strict=True):
            status = re.search(r"^Aggregate phase " + phase_id + r" exit ([0-9]{1,3})$", block, re.M)
            assertion = re.search(r"^(PASS|FAIL) " + phase_id + r" ", block, re.M)
            cleanup = re.search(r"^Owned cleanup (verified|incomplete) for jungle-imp-006-[a-f0-9]{16}$", block, re.M)
            evidence["aggregate"].append({
                "phase": phase_id, "exit": int(status[1]) if status else None,
                "assertion": assertion[1] if assertion else "unobserved",
                "table_counts": re.findall(r"^Product tables ([0-9]{1,6}) \(expected [0-9]{1,6}\)$", block, re.M)[:3],
                "cleanup": cleanup[1] if cleanup else "unobserved",
                "failure_excerpt": messaging_failure(phase_id, block),
            })
        marker = re.search(
            r"^PASS TECH-D01 IMP6-A01/A03 natural source FIFO redelivery and independent SQL ([0-9]{1,8}) ms$",
            log, re.M,
        )
        if marker:
            evidence["TECH-D01"] = {"assertion": "natural source FIFO redelivery and independent SQL",
                                    "duration_ms": int(marker[1])}
        oracle = re.search(
            r'^\{"gate":"TECH-D01","queue":"wager-transactions\.fifo","extension":60,'
            r'"redeliveryMs":([0-9]{1,8}),"wallMs":(-?[0-9]{1,9}),"identicalBody":true,'
            r'"changedReceipt":true,"receiveCount":2,"duplicateEffects":0\}$', log, re.M,
        )
        if oracle:
            evidence.setdefault("TECH-D01", {})["source_oracle"] = {
                "queue": "wager-transactions.fifo", "extension_seconds": 60, "redelivery_ms": int(oracle[1]),
                "wall_ms": int(oracle[2]), "identical_body": True, "changed_receipt": True,
                "receive_count": 2, "duplicate_effects": 0,
            }
        evidence["LocalStack_4.8.1_sqs_running"] = bool(re.search(r"^LocalStack 4\.8\.1 \S+ running$", log, re.M))
    if name == "runtime":
        evidence["milestones"] = [
            {"criteria": criteria, "excerpt": marker}
            for marker, criteria in zip(RUNTIME_MARKERS, RUNTIME_CRITERIA, strict=True)
            if re.search(r"^" + re.escape(marker) + (r" " if marker == RUNTIME_MARKERS[0] else r"$"), log, re.M)
        ]
        ready = re.search(r"^" + re.escape(RUNTIME_MARKERS[0]) + r"\s*(\[[\s\S]{1,512}?\]) +([0-9]{1,6})$",
                          log, re.M)
        if ready:
            roles = re.findall(r'\[\s*["\x27](' + "|".join(ROLES) + r')["\x27],\s*([0-9]{1,10})\s*\]', ready[1])
            evidence["role_readiness"] = {"roles": [role for role, _ in roles],
                                          "distinct_processes": len({pid for _, pid in roles}),
                                          "postgres_sessions": int(ready[2])}
        evidence["dependency_actions"] = [
            {"service": service, "action": action} for service, action in
            re.findall(r"^Owned dependency action (postgres|localstack) (start|stop) [a-f0-9]{12}$", log, re.M)[:12]
        ]
        cleanup = re.search(r"^Owned cleanup (verified|could not be verified) for jungle-imp-007-"
                            r"[a-f0-9]{16}$", log, re.M)
        evidence["cleanup"] = cleanup[1] if cleanup else "unobserved"
    return evidence


def messaging_failure(phase_id, block):
    line = re.search(r"^FAIL " + phase_id + r" [^\r\n]*", block, re.M)
    if not line:
        return None
    for excerpt in ("source natural expiry after extension not observed", "Timed out:", "AssertionError",
                    "UnknownFailure", "Error"):
        if excerpt in line[0]:
            return "FAIL " + phase_id + " " + excerpt
    return "FAIL " + phase_id


def failure_excerpt(log, source_paths):
    # Never carry assertion values, arbitrary messages, raw logs, stack dumps or untracked paths.
    categories = re.findall(
        r"^\s*(AssertionError|TimeoutError|TypeError|ReferenceError|SyntaxError|Error|error):", log, re.M,
    )
    if re.search(r"^\s*(?:Error|error): Timed out waiting for ", log, re.M):
        categories.append("Timed out waiting for fixture condition")
    locations = re.findall(r"(?:^|[/ (])((?:tests|src)/[a-zA-Z0-9_./-]{1,240}\.ts):([0-9]{1,6}):[0-9]{1,6}",
                           log, re.M)
    return {"categories": list(dict.fromkeys(categories))[:8],
            "locations": list(dict.fromkeys(f"{path}:{line}" for path, line in locations if path in source_paths))[:8]}


def check_counts(log, count, assertions):
    lines = (rf"^\s*{count} pass\s*$", r"^\s*0 fail\s*$", rf"^\s*{assertions} expect\(\) calls\s*$")
    require(all(re.search(line, log, re.M) for line in lines), "test-evidence-counts")


def main():
    require(os.environ.get("GITHUB_ACTIONS") == "true"
            and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
            and os.environ.get("GITHUB_REPOSITORY") == "n1imp/jungle-gaming-backend-challenge"
            and os.environ.get("GITHUB_REF") == "refs/heads/validation/imp-007-hosted-r3"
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
