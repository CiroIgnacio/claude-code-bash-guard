#!/usr/bin/env node
'use strict';

const os = require('node:os');
const path = require('node:path');
const kit = require('./lib/kit.js');

const PREFIXES = new Set(['sudo', 'doas', 'env', 'command', 'exec', 'nohup', 'time', 'nice', 'xargs', 'timeout']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish']);
const SHELL_VALUE_OPTS = new Set(['-o', '-O', '+o', '+O', '--rcfile', '--init-file']);
const GUARDRAIL_PATH = /\.claude[\\/]+(settings|kit\.json|(hooks|skills|agents|commands)\b)|\.mcp\.json/i;
const WRITE_HINT = /(>|\btee\b|\bcp\b|\bmv\b|\bsed\s+(-\w+\s+)*-i|\bperl\s+-\w*i|\brm\b|\bln\b|\btruncate\b|\binstall\b|\bchmod\b|\bdd\b)/;
const PUSH_VALUE_OPTS = new Set(['--repo', '-o', '--push-option', '--receive-pack', '--exec']);
const READERS = new Set([
  'cat', 'less', 'more', 'head', 'tail', 'bat', 'batcat', 'nl', 'tac', 'strings',
  'xxd', 'od', 'hexdump', 'grep', 'egrep', 'rg', 'awk', 'sed', 'cut', 'sort', 'base64', 'jq',
]);
const DB_CLIENTS = /\b(psql|mysql|mariadb|sqlite3|sqlcmd|mongosh|mongo|cockroach|clickhouse-client|duckdb)\b/;
const SAFE_ENV_SUFFIX = /\.(example|sample|template|dist|defaults)$/i;

function splitSegments(cmd) {
  const segments = [];
  let words = [];
  let cur = '';
  let hasCur = false;
  let quote = null;
  const pushWord = () => {
    if (hasCur) words.push(cur);
    cur = '';
    hasCur = false;
  };
  const pushSeg = () => {
    pushWord();
    if (words.length) segments.push(words);
    words = [];
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < cmd.length) cur += cmd[++i];
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      hasCur = true;
    } else if (c === '\\' && i + 1 < cmd.length) {
      cur += cmd[++i];
      hasCur = true;
    } else if (c === '\n') {
      pushSeg();
    } else if (/\s/.test(c)) {
      pushWord();
    } else if (';|&()`'.includes(c)) {
      pushSeg();
    } else {
      cur += c;
      hasCur = true;
    }
  }
  pushSeg();
  return segments;
}

function commandViews(words) {
  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++;
  const rest = words.slice(i);
  if (!rest.length) return [];
  const views = [];
  const wrapped = PREFIXES.has(path.basename(rest[0]));
  for (let j = 0; j < (wrapped ? rest.length : 1); j++) {
    views.push([path.basename(rest[j]), ...rest.slice(j + 1)]);
  }
  return views;
}

function inlineScript(cmd, args) {
  if (cmd === 'eval') return args.join(' ');
  if (!SHELLS.has(cmd)) return null;
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    if (SHELL_VALUE_OPTS.has(args[i])) i++;
    else if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(args[i])) return args.slice(i + 1).filter((a) => a !== '--').join('\n') || null;
  }
  return null;
}

function expandHome(p) {
  const home = os.homedir();
  return p.replace(/^~(?=\/|$)/, home).replace(/^\$\{?HOME\}?(?=\/|$)/, home);
}

function isDangerousDeleteTarget(target, cwd, project) {
  let t = expandHome(target);
  if (t === '*' || t.endsWith('/*')) t = t === '*' ? '.' : t.slice(0, -2) || '/';
  const abs = path.resolve(cwd, t);
  const home = os.homedir();
  if (abs === path.parse(abs).root) return true;
  if (abs === home) return true;
  if (path.dirname(abs) === path.parse(abs).root) return true;
  const proj = path.resolve(project);
  return proj === abs || proj.startsWith(abs + path.sep);
}

function checkRm(args, cwd, project) {
  let recursive = false;
  const targets = [];
  let endOfOpts = false;
  for (const a of args) {
    if (!endOfOpts && a === '--') endOfOpts = true;
    else if (!endOfOpts && a === '--recursive') recursive = true;
    else if (!endOfOpts && /^-[a-zA-Z]+$/.test(a)) {
      if (/[rR]/.test(a)) recursive = true;
    } else if (!endOfOpts && a.startsWith('--')) continue;
    else targets.push(a);
  }
  if (!recursive) return null;
  const bad = targets.find((t) => isDangerousDeleteTarget(t, cwd, project));
  return bad ? `recursive delete of a protected location (${bad}): filesystem root, a top-level directory, your home directory, or the project root/an ancestor of it` : null;
}

const FIND_SAFE_RUNNERS = new Set(['grep', 'egrep', 'cat', 'ls', 'stat', 'file', 'wc', 'head', 'tail', 'echo', 'printf', 'du', 'md5sum', 'sha256sum', 'basename', 'dirname']);

function checkFind(args, cwd, project) {
  const runners = args.flatMap((a, i) => {
    if (!/^-(exec|execdir|ok|okdir)$/.test(a)) return [];
    return [path.basename(args[i + 1] || '')];
  });
  const deletes = args.includes('-delete') || runners.some((r) => !FIND_SAFE_RUNNERS.has(r));
  if (!deletes) return null;
  let i = 0;
  while (i < args.length && /^-(H|L|P|D.*|O\d*)$/.test(args[i])) i += args[i] === '-D' ? 2 : 1;
  if (args[i] === '--') i++;
  const roots = [];
  for (; i < args.length; i++) {
    if (/^[-!(]/.test(args[i])) break;
    roots.push(args[i]);
  }
  const bad = (roots.length ? roots : ['.']).find((t) => isDangerousDeleteTarget(t, cwd, project));
  return bad ? `find with -delete/-exec over a protected location (${bad})` : null;
}

function parseGit(args) {
  let dir = null;
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    if (args[i] === '-C') dir = args[i + 1];
    i += ['-C', '-c', '--git-dir', '--work-tree'].includes(args[i]) ? 2 : 1;
  }
  return { dir, sub: args[i], rest: args.slice(i + 1) };
}

function checkGit(args, cwd, protectedBranches) {
  const { dir, sub, rest } = parseGit(args);
  const repoDir = dir ? path.resolve(cwd, dir) : cwd;
  const currentBranch = () => kit.git(repoDir, ['branch', '--show-current']) || null;
  const isProtected = (b) => b && protectedBranches.includes(b.replace(/^refs\/heads\//, ''));

  if (sub === 'push') {
    const force = rest.some((a) => /^(--force|--force-with-lease|--force-if-includes)(=|$)/.test(a) || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a));
    const del = rest.some((a) => a === '--delete' || a === '-d');
    const positional = [];
    for (let i = 0; i < rest.length; i++) {
      if (PUSH_VALUE_OPTS.has(rest[i])) i++;
      else if (!rest[i].startsWith('-')) positional.push(rest[i]);
    }
    const refspecs = positional.slice(1);
    const plusForce = refspecs.some((r) => r.startsWith('+'));
    const dsts = refspecs.map((r) => {
      const s = r.replace(/^\+/, '');
      return s.includes(':') ? s.split(':')[1] : s;
    });
    if (refspecs.some((r) => r.startsWith(':') && isProtected(r.slice(1))) || (del && dsts.some(isProtected))) {
      return 'deleting a protected remote branch';
    }
    if (force || plusForce) {
      if (dsts.some(isProtected)) return `force-push to a protected branch (${protectedBranches.join(', ')})`;
      if (!dsts.length) {
        const branch = currentBranch();
        if (!branch) return 'force-push whose target branch could not be determined';
        if (isProtected(branch)) return `force-push while on a protected branch (${branch})`;
      }
    }
  }
  const optName = (a) => a.split('=')[0].slice(2);
  const abbrev = (a, full, min) => a.startsWith('--') && optName(a).length >= min && full.startsWith(optName(a));
  if (['diff', 'log', 'show'].includes(sub) && rest.some((a) => abbrev(a, 'output', 3) || abbrev(a, 'ext-diff', 3))) {
    return 'git --output/--ext-diff writes files or runs external programs';
  }
  if (args.slice(0, args.indexOf(sub)).some((a) => a === '-c' || a.startsWith('--config-env'))) {
    return { ask: 'git -c overrides configuration (it can set pagers, hooks or aliases that run commands)' };
  }
  if (sub === 'clean' && rest.some((a) => /^-[a-zA-Z]*f/.test(a) || a === '--force') && rest.some((a) => /^-[a-zA-Z]*[xX]/.test(a))) {
    return { ask: 'git clean -x also deletes ignored files such as .env and local config' };
  }
  if (sub === 'reset' && rest.includes('--hard')) {
    const branch = currentBranch();
    if (isProtected(branch)) return { ask: `git reset --hard on protected branch "${branch}" discards uncommitted work` };
  }
  return null;
}

function checkSecretRead(cmd, args) {
  if (!READERS.has(cmd)) return null;
  const hit = args.filter((a) => !a.startsWith('-')).find((a) => {
    const base = path.basename(a);
    if (/^\.env(\..+)?$/.test(base) && !SAFE_ENV_SUFFIX.test(base)) return true;
    if (/^id_(rsa|dsa|ecdsa|ed25519)$/.test(base)) return true;
    return /\.(pem|key|p12|pfx)$/i.test(base) || base === '.netrc' || base === '.pgpass';
  });
  return hit ? `printing a secrets file (${hit}) would send its contents to the model` : null;
}

function checkChmod(args) {
  const recursive = args.some((a) => a === '--recursive' || /^-[a-zA-Z]*R[a-zA-Z]*$/.test(a));
  const open = args.some((a) => /^0?777$/.test(a) || /^(a|ugo)\+rwx$/.test(a));
  return recursive && open ? 'recursive chmod 777 makes every file world-writable' : null;
}

function checkRaw(raw) {
  if (/\b(curl|wget)\b[^\n]*\|\s*(sudo\s+(-\S+\s+)*)?(ba|z|da|k|fi)?sh(\s|$)/.test(raw) ||
      /\b(curl|wget)\b[^\n]*\|\s*(sudo\s+)?(python3?|node|perl|ruby)(\s|$)/.test(raw) ||
      /\b(ba|z)?sh\s+(-\w+\s+)*["']?\$\(\s*(curl|wget)\b/.test(raw) ||
      /<\(\s*(curl|wget)\b/.test(raw)) {
    return 'piping a remote script straight into a shell/interpreter (download it and review it first)';
  }
  if (GUARDRAIL_PATH.test(raw) && WRITE_HINT.test(raw)) {
    return "modifying files that grant tools, hooks or permissions (.claude/settings*.json, kit.json, hooks/, skills/, agents/, commands/, .mcp.json) from the shell";
  }
  const destructiveSql = /\b(drop\s+(database|schema)|truncate\s+(table\s+)?[\w"`.]+)/i;
  if (DB_CLIENTS.test(raw) && destructiveSql.test(raw)) return 'DROP DATABASE/SCHEMA or TRUNCATE through a database CLI';
  if (/\bdropdb\b/.test(raw) || /\.dropDatabase\s*\(/.test(raw)) return 'dropping a database';
  if (/\bprisma\s+migrate\s+reset\b/.test(raw) || /\bprisma\s+db\s+push\b[^\n]*--force-reset/.test(raw)) return 'resetting the database with Prisma';
  if (/\bmanage\.py\s+flush\b/.test(raw) || /\b(rails|rake)\s+db:(drop|reset)\b/.test(raw)) return 'wiping the database';
  return null;
}

function evaluate(command, cwd, project, protectedBranches, depth = 0) {
  const rawHit = checkRaw(command);
  if (rawHit) return { deny: rawHit };
  if (/(^|[\s;&|(`])(export\s+|env\s+|declare\s+-x\s+)?GIT_\w+=/.test(command) || (/\bgit\b/.test(command) && /(^|[\s;&|(`])(export\s+)?(PAGER|EDITOR|VISUAL|LESSOPEN)=/.test(command))) {
    return { ask: 'environment overrides for git (GIT_*, PAGER, EDITOR) can run arbitrary commands' };
  }
  const views = splitSegments(command).flatMap(commandViews);
  for (const [cmd, ...args] of views) {
    const inner = inlineScript(cmd, args);
    const nested = inner && depth < 3 ? evaluate(inner, cwd, project, protectedBranches, depth + 1) : null;
    if (nested) return nested;
    let hit = null;
    if (cmd === 'rm') hit = checkRm(args, cwd, project);
    else if (cmd === 'find') hit = checkFind(args, cwd, project);
    else if (cmd === 'git') hit = checkGit(args, cwd, protectedBranches);
    else if (cmd === 'chmod') hit = checkChmod(args);
    if (!hit) hit = checkSecretRead(cmd, args);
    if (hit) return typeof hit === 'string' ? { deny: hit } : hit;
  }
  return null;
}

function main() {
  let input;
  try {
    input = kit.parseInput(kit.readStdin());
  } catch (err) {
    kit.block(`guard-bash: could not parse hook input (${err.message}); blocking to be safe.`);
    return;
  }
  if (input.tool_name !== 'Bash') return;
  const command = input.tool_input && input.tool_input.command;
  if (typeof command !== 'string') {
    kit.block('guard-bash: Bash tool input has no command string; blocking to be safe.');
    return;
  }
  const project = kit.projectDir(input);
  const cwd = input.cwd || project;
  const config = kit.loadConfig(project);
  const result = evaluate(command, cwd, project, config.protectedBranches);
  if (!result) return;
  if (result.deny) {
    kit.block(`Blocked by guard-bash: ${result.deny}. If this is really intended, ask the user to run it manually.`);
  } else if (result.ask) {
    kit.emitJson({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason: `guard-bash: ${result.ask}`,
      },
    });
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    kit.block(`guard-bash: internal error (${err.message}); blocking to be safe.`);
  }
}

module.exports = { splitSegments, evaluate };
