'use strict';

// Minimal helpers used by guard-bash.cjs (a trimmed copy of the Hookyard kit's shared library).

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DEFAULT_CONFIG = {
  protectedBranches: ['main', 'master'],
};

function readStdin() {
  return fs.readFileSync(0, 'utf8');
}

function parseInput(raw) {
  const data = JSON.parse(raw);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('hook input is not a JSON object');
  }
  return data;
}

function projectDir(input) {
  return process.env.CLAUDE_PROJECT_DIR || (input && input.cwd) || process.cwd();
}

// Reads optional .claude/kit.json from the project; only "protectedBranches" is used.
function loadConfig(dir) {
  let user = {};
  try {
    user = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'kit.json'), 'utf8'));
  } catch {
    user = {};
  }
  if (!user || typeof user !== 'object' || Array.isArray(user)) user = {};
  const strings = (v, d) => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : d);
  return {
    ...DEFAULT_CONFIG,
    protectedBranches: strings(user.protectedBranches, DEFAULT_CONFIG.protectedBranches),
  };
}

function block(message) {
  process.stderr.write(`${message}\n`);
  process.exitCode = 2;
}

function emitJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
  process.exitCode = 0;
}

function git(dir, args) {
  try {
    return execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
  } catch {
    return null;
  }
}

module.exports = { DEFAULT_CONFIG, readStdin, parseInput, projectDir, loadConfig, block, emitJson, git };
