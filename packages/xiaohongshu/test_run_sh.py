"""run.sh keeps the venv in step with requirements.txt and keeps stdout for the MCP channel.

The Mac Mini's venv was built on 2026-09-01 with mcp 2.1.1. requirements.txt pinned mcp<2 on 09-20, but run.sh
only installed when .venv was missing, so the server failed to import FastMCP on every start until 12-06. The
first install also printed pip's "Collecting ..." lines on stdout, where the client expects JSON-RPC.

These tests run the real run.sh against a fake venv: pip and python only log their calls. No network.
"""
import os
import shutil
import stat
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent

FAKE_PIP = """#!/bin/bash
echo "pip $*" >> "$CALLS"
echo "Collecting mcp[cli]<2"
exit "${PIP_EXIT:-0}"
"""

FAKE_PYTHON = """#!/bin/bash
echo "python $*" >> "$CALLS"
echo '{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"name":"xiaohongshu"}}}'
"""

# Stands in for the system python3 when run.sh creates the venv: it lays down the fake pip and python, after emptying
# the folder first when asked to, as `python3 -m venv --clear` does. Like the real one, --clear on a symlinked .venv
# empties the folder the link points to and then fails, since .venv can't be made a folder.
FAKE_PYTHON3 = """#!/bin/bash
echo "python3 $*" >> "$CALLS"
case " $* " in *" --clear "*)
  if [ -L .venv ]; then
    for f in .venv/* .venv/.[!.]*; do if [ -e "$f" ] || [ -L "$f" ]; then rm -rf "$f"; fi; done
    echo "Error: Unable to create directory '.venv'" >&2
    exit 1
  fi
  rm -rf .venv ;;
esac
mkdir -p .venv/bin
cp "$FAKES/pip" "$FAKES/python" .venv/bin/
"""


def _script(path: Path, text: str) -> None:
    path.write_text(text)
    path.chmod(path.stat().st_mode | stat.S_IXUSR)


class RunShTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="xhs-run-"))
        self.pkg = self.tmp / "xiaohongshu"
        self.pkg.mkdir()
        shutil.copy2(HERE / "run.sh", self.pkg / "run.sh")
        (self.pkg / "requirements.txt").write_text("mcp[cli]>=1.0.0,<2\n")
        self.fakes = self.tmp / "fakes"
        self.fakes.mkdir()
        _script(self.fakes / "pip", FAKE_PIP)
        _script(self.fakes / "python", FAKE_PYTHON)
        self.bin = self.tmp / "bin"
        self.bin.mkdir()
        _script(self.bin / "python3", FAKE_PYTHON3)
        self.calls = self.tmp / "calls.log"

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def make_venv(self, age_s: int = 0) -> None:
        """A venv that already exists, as on the Mini; its files dated age_s seconds ago."""
        venv_bin = self.pkg / ".venv" / "bin"
        venv_bin.mkdir(parents=True)
        shutil.copy2(self.fakes / "pip", venv_bin / "pip")
        shutil.copy2(self.fakes / "python", venv_bin / "python")
        then = time.time() - age_s
        for path in [*venv_bin.iterdir(), venv_bin, venv_bin.parent]:
            os.utime(path, (then, then))

    def start(self, pip_exit: int = 0) -> subprocess.CompletedProcess:
        env = {
            "PATH": f"{self.bin}:/usr/bin:/bin",
            "HOME": str(self.tmp),
            "CALLS": str(self.calls),
            "FAKES": str(self.fakes),
            "PIP_EXIT": str(pip_exit),
        }
        return subprocess.run(
            ["/bin/bash", str(self.pkg / "run.sh")],
            input='{"jsonrpc":"2.0","id":1,"method":"initialize"}\n',
            capture_output=True, text=True, env=env, timeout=30,
        )

    def calls_made(self) -> list[str]:
        return self.calls.read_text().splitlines() if self.calls.exists() else []

    def pip_calls(self) -> list[str]:
        return [c for c in self.calls_made() if c.startswith("pip ")]

    def test_old_venv_gets_the_requirements_installed(self) -> None:
        # The Mini's case: the venv predates the mcp<2 pin and run.sh had never installed into it since.
        self.make_venv(age_s=86400)
        r = self.start()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(len(self.pip_calls()), 1, self.calls_made())
        self.assertIn("-r requirements.txt", self.pip_calls()[0])
        self.assertEqual(self.calls_made()[-1], "python mcp_server.py")

    def test_second_start_installs_nothing(self) -> None:
        self.make_venv(age_s=86400)
        self.start()
        self.start()
        self.assertEqual(len(self.pip_calls()), 1, self.calls_made())
        self.assertEqual(self.calls_made().count("python mcp_server.py"), 2)

    def test_changed_requirements_install_again(self) -> None:
        self.make_venv(age_s=86400)
        self.start()
        later = time.time() + 5
        os.utime(self.pkg / "requirements.txt", (later, later))
        self.start()
        self.assertEqual(len(self.pip_calls()), 2, self.calls_made())

    def test_failed_install_stops_and_tries_again_next_start(self) -> None:
        self.make_venv(age_s=86400)
        r = self.start(pip_exit=1)
        self.assertNotEqual(r.returncode, 0)
        self.assertNotIn("python mcp_server.py", self.calls_made())
        self.start()
        self.assertEqual(len(self.pip_calls()), 2, self.calls_made())
        self.assertEqual(self.calls_made()[-1], "python mcp_server.py")

    def test_venv_without_pip_is_built_again(self) -> None:
        # `python3 -m venv` cut off after bin/python and before ensurepip (a client that kills a slow start, or Linux
        # without python3-venv): every later start found bin/python, skipped the venv and failed on the missing pip.
        self.make_venv(age_s=86400)
        (self.pkg / ".venv" / "bin" / "pip").unlink()
        r = self.start()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(any(c.startswith("python3 -m venv") for c in self.calls_made()), self.calls_made())
        self.assertEqual(len(self.pip_calls()), 1, self.calls_made())
        self.assertEqual(self.calls_made()[-1], "python mcp_server.py")

    def test_venv_whose_python_is_gone_is_built_again(self) -> None:
        # A Homebrew upgrade removes the python the venv links to; the stamp is still there and newer than
        # requirements.txt, so only a check of bin/python itself notices.
        self.make_venv(age_s=86400)
        self.start()
        python = self.pkg / ".venv" / "bin" / "python"
        python.unlink()
        python.symlink_to(self.tmp / "gone" / "python3.12")
        r = self.start()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(any(c.startswith("python3 -m venv") for c in self.calls_made()), self.calls_made())
        self.assertEqual(len(self.pip_calls()), 2, self.calls_made())
        self.assertEqual(self.calls_made()[-1], "python mcp_server.py")

    def symlinked_venv(self, *tools: str) -> Path:
        """A .venv that is a symlink to a venv kept elsewhere, holding only `tools` and a file of its own."""
        shared = self.tmp / "shared-venv"
        (shared / "bin").mkdir(parents=True)
        for tool in tools:
            shutil.copy2(self.fakes / tool, shared / "bin" / tool)
        (shared / "precious.txt").write_text("keep")
        (self.pkg / ".venv").symlink_to(shared)
        return shared

    def test_symlinked_venv_that_cannot_run_is_left_alone(self) -> None:
        # A worktree's .venv linked to the main clone's venv, or a shared `uv venv` with no pip: rebuilding it with
        # --clear emptied the folder the link points to, then failed, so every later start failed too.
        shared = self.symlinked_venv("python")
        r = self.start()
        self.assertTrue((shared / "precious.txt").exists(), "the linked folder was emptied")
        self.assertTrue((shared / "bin" / "python").exists(), "the linked folder was emptied")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn(".venv is a symlink", r.stderr)
        self.assertFalse(any(c.startswith("python3 ") for c in self.calls_made()), self.calls_made())
        self.assertNotIn("python mcp_server.py", self.calls_made())

    def test_symlinked_venv_that_runs_still_starts(self) -> None:
        shared = self.symlinked_venv("python", "pip")
        r = self.start()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.calls_made()[-1], "python mcp_server.py")
        self.assertTrue((shared / "precious.txt").exists())

    def test_first_install_keeps_stdout_for_the_server(self) -> None:
        # No venv yet: run.sh builds one. Only the server's JSON-RPC may reach stdout.
        r = self.start()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.calls_made()[0], "python3 -m venv --clear .venv")
        self.assertNotIn("Collecting", r.stdout)
        self.assertTrue(r.stdout.startswith('{"jsonrpc"'), r.stdout)


if __name__ == "__main__":
    unittest.main()
