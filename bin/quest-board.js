#!/usr/bin/env node
"use strict";
// Thin entry point for the @not-so-fat/quest-board npm package.
//
// The Python renderer is bundled in this tarball under src/, at the
// exact version this package claims (pinned by the npm version).
// This shim only locates a Python >= 3.10 interpreter and execs the
// bundled renderer with the caller's arguments. It runs no install
// hooks, declares no dependencies, and makes no network calls: the
// renderer itself is standard-library only.
//
// Prerequisites: Node >= 18 (to run this shim) and Python >= 3.10 on
// PATH. Set QUEST_BOARD_PYTHON to a specific interpreter to override
// discovery (for example a uv-created venv python). The uv/pip Python
// install documented in the README keeps working unchanged.
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

function pythonSupports(candidate) {
  const probe = spawnSync(
    candidate,
    ["-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)"],
    { encoding: "utf8" },
  );
  return !probe.error && probe.status === 0;
}

function findPython() {
  const override = process.env.QUEST_BOARD_PYTHON;
  if (override) {
    return pythonSupports(override) ? override : null;
  }
  const candidates = process.platform === "win32"
    ? ["python", "python3", "py"]
    : ["python3", "python"];
  for (const candidate of candidates) {
    if (pythonSupports(candidate)) {
      return candidate;
    }
  }
  return null;
}

const python = findPython();
if (!python) {
  process.stderr.write(
    "quest-board: Python 3.10 or newer is required but was not found on PATH.\n" +
    "Install Python 3.10+, or set QUEST_BOARD_PYTHON to an interpreter, or use\n" +
    "the Python install instead: uv tool install quest-board (see the README).\n",
  );
  process.exit(1);
}

const packageRoot = path.resolve(__dirname, "..");
const bundledSrc = path.join(packageRoot, "src");
if (!fs.existsSync(path.join(bundledSrc, "quest_board", "cli.py"))) {
  process.stderr.write(
    "quest-board: bundled renderer not found next to this shim; " +
    "reinstall the @not-so-fat/quest-board package.\n",
  );
  process.exit(1);
}

const existing = process.env.PYTHONPATH;
const env = {
  ...process.env,
  PYTHONPATH: existing ? bundledSrc + path.delimiter + existing : bundledSrc,
};

// No shell: the interpreter and module are fixed here, and every
// argument passes through untouched.
const child = spawn(python, ["-m", "quest_board", ...process.argv.slice(2)], {
  stdio: "inherit",
  env,
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (!child.killed) {
      child.kill(signal);
    }
  });
}

child.on("error", (err) => {
  process.stderr.write(`quest-board: failed to run ${python}: ${err.message}\n`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.exit(1);
  }
  process.exit(code === null ? 1 : code);
});
