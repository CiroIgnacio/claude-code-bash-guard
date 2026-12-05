#!/usr/bin/env node
'use strict';

// Zero-dependency test runner: `node tests/run.js`
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const HOOK = path.join(ROOT, 'guard-bash.cjs');
const FIXTURES = path.join(__dirname, 'fixtures');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-bash-test-'));

let passed = 0;
const failures = [];

function check(name, ok, detail = '') {
  if (ok) passed++;
  else failures.push(`${name}${detail ? `\n      ${detail}` : ''}`);
}

function payload(project, overrides = {}) {
  const raw = fs.readFileSync(path.join(FIXTURES, 'payloads', 'pre-tool-use-bash.json'), 'utf8');
  const base = JSON.parse(raw.split('{{PROJECT}}').join(project.split('\\').join('/')));
  return { ...base, ...overrides };
}

function runHook(input, project, hook = HOOK) {
  const res = spawnSync(process.execPath, [hook], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: project || '' },
    timeout: 30000,
  });
  return { code: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function git(dir, ...args) {
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { stdio: 'ignore' });
}

function makeProject(name, branch) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  if (branch) {
    git(dir, 'init', '-q');
    git(dir, 'checkout', '-q', '-b', branch);
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
  }
  return dir;
}

function verdict(res) {
  if (res.code === 2) return 'deny';
  if (res.code !== 0) return `exit ${res.code}`;
  try {
    const out = JSON.parse(res.stdout || '{}');
    return (out.hookSpecificOutput && out.hookSpecificOutput.permissionDecision) || 'allow';
  } catch {
    return 'allow';
  }
}

function main() {
  const plain = makeProject('guard-plain');
  const repos = { main: makeProject('repo-main', 'main'), feature: makeProject('repo-feature', 'feature') };
  const cases = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'guard-bash.cases.json'), 'utf8'));
  for (const c of cases) {
    const project = c.repo ? repos[c.repo] : plain;
    const command = c.command.split('{{PROJECT}}').join(project);
    const res = runHook(payload(project, { tool_input: { command } }), project);
    const got = verdict(res);
    check(`${c.expect.padEnd(5)} ${c.command}${c.repo ? ` (on ${c.repo})` : ''}`, got === c.expect, `got ${got}; stderr: ${res.stderr.trim()}`);
    if (got === 'deny') check(`stderr explains block: ${c.command}`, /guard-bash/.test(res.stderr));
  }
  const other = runHook(payload(plain, { tool_name: 'Read', tool_input: { file_path: '.env' } }), plain);
  check('ignores non-Bash tools', other.code === 0);
  const bad = runHook('{not json', plain);
  check('fails closed on malformed JSON (exit 2)', bad.code === 2, `exit ${bad.code}`);
  const noCmd = runHook(payload(plain, { tool_input: {} }), plain);
  check('fails closed when command is missing', noCmd.code === 2);
  fs.mkdirSync(path.join(repos.feature, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(repos.feature, '.claude', 'kit.json'), JSON.stringify({ protectedBranches: ['feature'] }));
  const custom = runHook(payload(repos.feature, { tool_input: { command: 'git push --force' } }), repos.feature);
  check('protectedBranches is configurable via .claude/kit.json', custom.code === 2);
  testEsm();
}

function testEsm() {
  const esm = makeProject('esm-project');
  fs.writeFileSync(path.join(esm, 'package.json'), JSON.stringify({ name: 'esm-app', type: 'module' }));
  const hooks = path.join(esm, '.claude', 'hooks');
  fs.mkdirSync(path.join(hooks, 'lib'), { recursive: true });
  fs.copyFileSync(HOOK, path.join(hooks, 'guard-bash.cjs'));
  fs.copyFileSync(path.join(ROOT, 'lib', 'kit.cjs'), path.join(hooks, 'lib', 'kit.cjs'));
  const probe = path.join(hooks, 'probe.js');
  fs.writeFileSync(probe, "require('node:fs');\n");
  const legacy = spawnSync(process.execPath, [probe], { encoding: 'utf8' });
  check('control: a CommonJS .js file fails inside a "type": "module" project', legacy.status !== 0 && /require is not defined/.test(legacy.stderr), legacy.stderr);
  fs.unlinkSync(probe);
  const installed = path.join(hooks, 'guard-bash.cjs');
  const run = (command) => verdict(runHook(payload(esm, { tool_input: { command } }), esm, installed));
  check('ESM project: installed guard-bash.cjs allows npm test', run('npm test') === 'allow');
  check('ESM project: installed guard-bash.cjs denies rm -rf ~', run('rm -rf ~') === 'deny');
  check('ESM project: installed guard-bash.cjs denies cat .env', run('cat .env') === 'deny');
}

try {
  main();
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
for (const f of failures) console.log(`FAIL ${f}`);
console.log(`\n${passed} passed, ${failures.length} failed`);
process.exitCode = failures.length ? 1 : 0;
