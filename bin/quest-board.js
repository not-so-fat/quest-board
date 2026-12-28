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
// install documented in the README keeps working unchanged. The
// bundled src tree is put first on sys.path by the bootstrap below
// (never via PYTHONPATH, which the caller's directory would beat).
// Both interpreter launches use `-E -s`: PYTHON* environment variables
// (including a caller PYTHONPATH carrying a sitecustomize module or a
// conflicting quest_board) and the per-user site-packages are ignored,
// so no startup hook runs before the bootstrap controls sys.path.
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

function pythonSupports(candidate) {
  const probe = spawnSync(
    candidate,
    ["-E", "-s", "-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)"],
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

// Run the bundled renderer independently of the caller's directory
// and environment. `python -m` puts the current directory ("" in
// sys.path) ahead of PYTHONPATH, so a `quest_board` package in the
// caller's directory would shadow the pinned bundled renderer this
// shim claims to run; a caller PYTHONPATH could likewise smuggle in
// a sitecustomize hook that runs before any bootstrap code. The `-E
// -s` flags above already ignore PYTHON* env vars and the user site
// at startup. The bootstrap below drops ""/cwd entries
// from sys.path, puts the bundled src tree first, and only then
// loads the module by name, so no caller-directory entry can win.
// No shell: the interpreter, bootstrap and bundled path are fixed
// here, and every user argument passes through untouched after them.
const bootstrap = [
  "import os, runpy, sys",
  "src = sys.argv[1]",
  "cwd = os.path.abspath(os.getcwd())",
  "sys.path = [p for p in sys.path",
  "            if p not in ('', '.') and os.path.abspath(p) != cwd]",
  "sys.path.insert(0, src)",
  "sys.argv = ['quest-board'] + sys.argv[2:]",
  "runpy.run_module('quest_board', run_name='__main__', alter_sys=True)",
].join("\n");

const child = spawn(
  python,
  ["-E", "-s", "-c", bootstrap, bundledSrc, ...process.argv.slice(2)],
  { stdio: "inherit" },
);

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
