import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="POSIX shell script")

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/check.sh"


@pytest.fixture
def harness(tmp_path):
    root = tmp_path / "repo"
    (root / "scripts").mkdir(parents=True)
    shutil.copy(SCRIPT, root / "scripts/check.sh")
    for path in ("node_modules/@playwright/test", "tests/js"):
        (root / path).mkdir(parents=True)
    (root / "tests/js/example.test.mjs").touch()
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (bin_dir / "dirname").symlink_to(shutil.which("dirname"))
    for name in ("python", "node", "npm"):
        stub = bin_dir / name
        stub.write_text(
            '#!/bin/sh\n'
            'case "$1" in -c) exit "${MODULE_STATUS:-0}";; esac\n'
            'printf "%s %s\\n" "${0##*/}" "$*" >> "$LOG"\n'
            'if [ "${FAIL_STAGE:-}" = "${0##*/} $*" ]; then exit 23; fi\n'
        )
        stub.chmod(0o755)
    log = tmp_path / "commands"
    env = {**os.environ, "PATH": str(bin_dir), "LOG": str(log)}

    def run(*args, **extra_env):
        result = subprocess.run(
            ["/bin/sh", str(root / "scripts/check.sh"), *args],
            cwd=tmp_path,
            env={**env, **extra_env},
            text=True,
            capture_output=True,
        )
        return result, log.read_text().splitlines() if log.exists() else []

    return root, bin_dir, run


def test_stages_run_in_order_from_any_directory(harness):
    _, _, run = harness
    result, commands = run()
    assert result.returncode == 0, result.stderr
    assert commands == [
        "python -m ruff check src tests tools",
        "python -m pytest -q",
        "npm run build --prefix packages/face-capture",
        "node --test tests/js/example.test.mjs",
        "npm test --prefix packages/face-capture",
        "npm run test:e2e --prefix packages/face-capture",
    ]


def test_first_failure_preserves_status(harness):
    _, _, run = harness
    result, commands = run(FAIL_STAGE="python -m pytest -q")
    assert result.returncode == 23
    assert commands == ["python -m ruff check src tests tools", "python -m pytest -q"]


def test_no_e2e_skips_stage_and_dependencies(harness):
    root, _, run = harness
    (root / "node_modules/@playwright/test").rmdir()
    result, commands = run("--no-e2e")
    assert result.returncode == 0
    assert commands == [
        "python -m ruff check src tests tools",
        "python -m pytest -q",
        "npm run build --prefix packages/face-capture",
        "node --test tests/js/example.test.mjs",
        "npm test --prefix packages/face-capture",
    ]
    assert "SKIPPED" in result.stdout


def test_missing_tool_prints_install_command(harness):
    _, bin_dir, run = harness
    (bin_dir / "npm").unlink()
    result, commands = run()
    assert result.returncode != 0
    assert "npm" in result.stdout + result.stderr
    assert "install" in result.stdout + result.stderr
    assert commands == [
        "python -m ruff check src tests tools",
        "python -m pytest -q",
    ]


def test_missing_python_module_prints_install_command(harness):
    _, _, run = harness
    result, commands = run(MODULE_STATUS="1")
    assert result.returncode != 0
    assert 'python -m pip install -e ".[dev]"' in result.stdout + result.stderr
    assert not commands


def test_missing_e2e_dependencies_print_install_commands(harness):
    root, _, run = harness
    (root / "node_modules/@playwright/test").rmdir()
    result, commands = run()
    assert result.returncode != 0
    assert "npm ci" in result.stdout + result.stderr
    assert commands == [
        "python -m ruff check src tests tools",
        "python -m pytest -q",
        "npm run build --prefix packages/face-capture",
        "node --test tests/js/example.test.mjs",
        "npm test --prefix packages/face-capture",
    ]
