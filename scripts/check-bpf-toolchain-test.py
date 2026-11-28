# SPDX-License-Identifier: AGPL-3.0-only
"""Exercise the CI BPF package setup with a private dpkg database and offline APT commands.

The installed versions come from the actual setup's pinned install request. A private command
directory supplies package downloads, index refreshes and installations without modifying the
host. For the stalled refresh, GNU timeout uses a shortened deadline.
"""

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import unittest


SETUP = Path(__file__).resolve().with_name("setup-bpf-toolchain.sh")
WORKFLOW = SETUP.parents[1] / ".github/workflows/ci.yml"


def write_status(path, pins, status="install ok installed"):
    path.write_text("".join(
        f"Package: {name}\nStatus: {status}\nArchitecture: all\nVersion: {version}\n"
        "Maintainer: CI Fixture <ci@example.invalid>\nDescription: fixture package\n\n"
        for name, version in pins.items()
    ))


def apt(arguments):
    root = Path(os.environ["DPKG_ADMINDIR"])
    mode = os.environ["BPF_APT_FIXTURE"]
    if "update" in arguments:
        action = "update"
    elif "install" in arguments:
        action = "download" if "--download-only" in arguments else "install"
    else:
        raise ValueError(arguments)
    with (root / "requests").open("a") as events:
        events.write(json.dumps([action, arguments]) + "\n")

    if action == "update":
        if mode == "unavailable-update":
            return 100
        if mode == "stalled-update":
            if os.environ.get("BPF_FIXTURE_TIMEOUT"):
                time.sleep(10)
            # The unbounded original command also exits promptly in a failing regression.
            return 100
        (root / "updated").touch()
    elif action == "download":
        if mode in ("stale-index", "stalled-update") and not (root / "updated").exists():
            return 100
    else:
        pins = dict(arg.split("=", 1) for arg in arguments if re.fullmatch(r"[a-z0-9.+-]+=[^\s]+", arg))
        if mode == "install-failure":
            return 100
        if mode != "unchanged-versions":
            write_status(root / "status", pins)
        (root / "install-pins").write_text(json.dumps(pins))
    return 0


class BpfWorkflow(unittest.TestCase):
    def test_rebuild_runs_the_toolchain_setup_with_a_step_deadline(self):
        marker = "      - name: The BPF object is its source, compiled\n"
        _, found, following = WORKFLOW.read_text().partition(marker)
        self.assertTrue(found, "BPF rebuild step is missing")
        step = following.split("\n      - ", 1)[0]
        settings, _, script = step.partition("        run: |\n")
        limit = re.search(r"^        timeout-minutes: ([0-9]+)$", settings, re.MULTILINE)
        self.assertIsNotNone(limit, "the whole BPF verification step needs an explicit timeout")
        self.assertIn(int(limit[1]), range(1, 16), "the BPF verification should release the runner within 15 minutes")
        commands = [line.strip() for line in script.splitlines()]
        setup = commands.index("bash scripts/setup-bpf-toolchain.sh")
        build = commands.index("sh bpf/build.sh")
        compare = commands.index("git diff --exit-code -- bpf/network.bpf.o bpf/rejected.bpf.o")
        self.assertLess(setup, build)
        self.assertLess(build, compare)


class BpfToolchain(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.command("sudo", 'exec "$@"\n')
        self.command("apt-get", f'exec "{sys.executable}" "{Path(__file__).resolve()}" apt-get "$@"\n')
        # Keep the real timeout's termination semantics without waiting minutes in CI.
        self.command("timeout", """case "$BPF_APT_FIXTURE $*" in
  stalled-update*" update") ;;
  *) exec /usr/bin/timeout "$@" ;;
esac
case "$1" in --kill-after=*) shift ;; esac
case "$1" in ''|0|0s|0m|0h) exit 2 ;; esac
shift
export BPF_FIXTURE_TIMEOUT=1
exec /usr/bin/timeout --kill-after=1s 0.5s "$@"
""")
        (self.root / "status").touch()
        self.assert_success(self.run_setup("available"))
        self.pins = json.loads((self.root / "install-pins").read_text())
        self.assertEqual(set(self.pins), {"clang-18", "llvm-18", "libbpf-dev"})

    def command(self, name, script):
        path = self.bin / name
        path.write_text("#!/bin/sh\nset -eu\n" + script)
        path.chmod(0o755)

    def run_setup(self, mode):
        (self.root / "updated").unlink(missing_ok=True)
        (self.root / "requests").write_text("")
        environment = {"PATH": str(self.bin) + os.pathsep + os.defpath,
                       "DPKG_ADMINDIR": str(self.root), "BPF_APT_FIXTURE": mode}
        return subprocess.run(["bash", SETUP], env=environment, cwd=self.root,
                              capture_output=True, text=True, timeout=5)

    def actions(self):
        return [json.loads(line)[0] for line in (self.root / "requests").read_text().splitlines()]

    def assert_success(self, result):
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def mixed_runner(self):
        # The observed Ubuntu runner had the pinned compiler and LLVM, but still needed the headers.
        write_status(self.root / "status", {k: v for k, v in self.pins.items() if k != "libbpf-dev"})

    def test_installed_toolchain_needs_no_apt(self):
        write_status(self.root / "status", self.pins, "hold ok installed")
        result = self.run_setup("unavailable-update")
        self.assertEqual(self.actions(), [], "APT contacted for a fully installed pinned toolchain")
        self.assert_success(result)

    def test_cached_index_supplies_missing_headers_during_refresh_outage(self):
        self.mixed_runner()
        result = self.run_setup("unavailable-update")
        self.assertEqual(self.actions(), ["download", "install"], "usable indexes should supply the missing headers")
        install = json.loads((self.root / "requests").read_text().splitlines()[-1])[1]
        self.assertIn("--no-download", install, "installation must use the verified local packages")
        self.assert_success(result)

    def test_stale_index_is_refreshed_before_install(self):
        self.mixed_runner()
        result = self.run_setup("stale-index")
        self.assertEqual(self.actions(), ["download", "update", "download", "install"])
        self.assert_success(result)

    def test_stalled_refresh_is_terminated_before_install(self):
        self.mixed_runner()
        result = self.run_setup("stalled-update")
        self.assertEqual(self.actions(), ["download", "update"])
        self.assertEqual(result.returncode, 124, "GNU timeout must terminate a stalled refresh")

    def test_failed_install_is_not_repeated(self):
        self.mixed_runner()
        result = self.run_setup("install-failure")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.actions().count("install"), 1)

    def test_unconfigured_or_wrong_version_is_refused_after_install(self):
        for status, pins in [("install ok unpacked", self.pins),
                             ("install ok installed", {**self.pins, "libbpf-dev": "0.1"})]:
            with self.subTest(status=status):
                write_status(self.root / "status", pins, status)
                result = self.run_setup("unchanged-versions")
                self.assertIn("install", self.actions())
                self.assertNotEqual(result.returncode, 0, "setup accepted unconfigured or mismatched tools")


if __name__ == "__main__":
    if sys.argv[1:2] == ["apt-get"]:
        sys.exit(apt(sys.argv[2:]))
    unittest.main(verbosity=2)
