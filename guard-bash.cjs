#!/usr/bin/env node
'use strict';

const os = require('node:os');
const path = require('node:path');
const kit = require('./lib/kit.cjs');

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
const SECRET_SAMPLES = ['.env', '.env.local', '.env.production', 'id_rsa', 'id_ed25519', 'server.pem', 'server.key', 'cert.p12', '.netrc', '.pgpass'];
const DIR_CHANGERS = new Set(['cd', 'pushd', 'popd']);
const MAX_DIRS = 16;
const CD_PREFIXES = new Set(['{', '!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'builtin', 'command', 'time']);
const DECLARERS = new Set(['export', 'declare', 'typeset', 'local', 'readonly']);
const WHOLE_TREE = /^(\.\/?|\*|:\/?\.?\*?|:\(top\).*)$/;

const ANSI_SIMPLE = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v' };

function ansiEscape(cmd, i) {
  const c = cmd[i];
  const take = (re, max, base) => {
    let j = 0;
    while (j < max && re.test(cmd[i + 1 + j] || '')) j++;
    return j ? [String.fromCodePoint(parseInt(cmd.slice(i + 1, i + 1 + j), base)), j + 1] : [c, 1];
  };
  if (c === 'x') return take(/[0-9a-fA-F]/, 2, 16);
  if (c === 'u') return take(/[0-9a-fA-F]/, 4, 16);
  if (c === 'U') return take(/[0-9a-fA-F]/, 8, 16);
  if (/[0-7]/.test(c)) {
    let j = 0;
    while (j < 3 && /[0-7]/.test(cmd[i + j] || '')) j++;
    return [String.fromCharCode(parseInt(cmd.slice(i, i + j), 8)), j];
  }
  return [ANSI_SIMPLE[c] || c, 1];
}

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
      if (quote === 'ansi' && c === '\\' && i + 1 < cmd.length) {
        const [text, used] = ansiEscape(cmd, i + 1);
        cur += text;
        i += used;
      } else if (c === (quote === 'ansi' ? "'" : quote)) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < cmd.length) cur += cmd[++i];
      else cur += c;
      continue;
    }
    if (c === '$' && (cmd[i + 1] === "'" || cmd[i + 1] === '"')) {
      quote = cmd[++i] === "'" ? 'ansi' : '"';
      hasCur = true;
    } else if (c === "'" || c === '"') {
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

const VAR_REF = /\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/;
const MAX_VARIANTS = 16;

function expandVars(word, vars) {
  const m = VAR_REF.exec(word);
  if (!m) return [word];
  const values = Object.prototype.hasOwnProperty.call(vars, m[1]) ? vars[m[1]] : [null];
  const out = [];
  const tails = expandVars(word.slice(m.index + m[0].length), vars);
  let truncated = Boolean(tails.truncated);
  for (const v of values) {
    const head = word.slice(0, m.index) + (v === null ? m[0].replace('$', '\u0000') : v);
    for (const rest of tails) {
      if (out.length < MAX_VARIANTS) out.push(head + rest);
      else truncated = true;
    }
  }
  const result = out.map((w) => w.split('\u0000').join('$'));
  result.truncated = truncated;
  return result;
}

function collectAssignments(words, vars) {
  const declarer = DECLARERS.has(words[0]);
  const assignments = words.slice(declarer ? 1 : 0).map((w) => /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(w));
  if (!declarer && assignments.some((m) => !m)) return;
  let overflow = false;
  for (const m of assignments) {
    if (!m) continue;
    const expanded = expandVars(m[2], vars);
    const values = [...new Set([...(vars[m[1]] || []), ...expanded])];
    overflow = overflow || expanded.truncated || values.length > MAX_VARIANTS;
    vars[m[1]] = values.slice(-MAX_VARIANTS);
  }
  return overflow;
}

function changeDir(words, cwd) {
  const cmd = path.basename(words[0]);
  if (cmd === 'popd') return null;
  const args = words.slice(1).filter((a) => a !== '--' && !/^-[LPe@]+$/.test(a));
  if (!args.length) return cmd === 'cd' ? os.homedir() : null;
  const t = expandHome(args[0]);
  if (t.startsWith('~')) return null;
  if (t === '-' || /^[+-]\d/.test(t) || /[$`*?[{]/.test(t)) return null;
  if (cwd === null && !path.isAbsolute(t)) return null;
  return path.resolve(cwd || '/', t);
}

function commandSubstitutions(command) {
  const out = [];
  for (const re of [/\$\(([^()]*)\)/g, /`([^`]*)`/g]) {
    for (const m of command.matchAll(re)) if (m[1].trim()) out.push(m[1]);
  }
  return out;
}

const BRACE_GROUP = /\{([^{}]*,[^{}]*)\}/;

function expandBraces(word, limit = 64) {
  let words = [word];
  while (words.some((w) => BRACE_GROUP.test(w))) {
    const next = words.flatMap((w) => {
      const m = BRACE_GROUP.exec(w);
      if (!m) return [w];
      return m[1].split(',').map((alt) => w.slice(0, m.index) + alt + w.slice(m.index + m[0].length));
    });
    words = [...new Set(next)];
    if (words.length > limit) return null;
  }
  return words;
}

function isSecretName(base) {
  if (/^\.env(\..+)?$/.test(base) && !SAFE_ENV_SUFFIX.test(base)) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)$/.test(base)) return true;
  return /\.(pem|key|p12|pfx)$/i.test(base) || base === '.netrc' || base === '.pgpass';
}

function globMatchesSecret(base) {
  if (!/[*?[]/.test(base)) return false;
  let re = '';
  for (let i = 0; i < base.length; i++) {
    const c = base[i];
    const end = c === '[' ? base.indexOf(']', i + 2) : -1;
    if (c === '*') re += '.*';
    else if (c === '?') re += '.';
    else if (end > i) {
      re += `[${base.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`;
      i = end;
    } else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  let rx;
  try {
    rx = new RegExp(`^${re}$`);
  } catch {
    return true;
  }
  return SECRET_SAMPLES.some((name) => rx.test(name) && (!name.startsWith('.') || base.startsWith('.')));
}

function isSecretPath(arg) {
  const words = expandBraces(arg);
  if (!words) return true;
  return words.some((a) => {
    const base = path.basename(a);
    return isSecretName(base) || globMatchesSecret(base);
  });
}

function redirectedSecret(words) {
  for (let i = 0; i < words.length; i++) {
    const m = /^\d*<(?![<(&>])(.*)$/.exec(words[i]);
    if (!m) continue;
    const target = m[1] || words[i + 1] || '';
    if (isSecretPath(target)) return target;
  }
  return null;
}

const PWD_VAR = /^\$\{?PWD\}?(?=\/|$)/;

function dangerousTarget(targets, dirs, project) {
  return targets.find((t) => {
    if (PWD_VAR.test(t)) return dirs.some((d) => d !== null && isDangerousDeleteTarget(t.replace(PWD_VAR, d), '/', project));
    if (path.isAbsolute(expandHome(t))) return isDangerousDeleteTarget(t, '/', project);
    return dirs.some((d) => d !== null && isDangerousDeleteTarget(t, d, project));
  });
}

function unresolvedRelative(targets, dirs) {
  return dirs.includes(null) && targets.some((t) => PWD_VAR.test(t) || !path.isAbsolute(expandHome(t)));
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

function checkRm(args, dirs, project) {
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
  const bad = dangerousTarget(targets, dirs, project);
  if (bad) return `recursive delete of a protected location (${bad}): filesystem root, a top-level directory, your home directory, or the project root/an ancestor of it`;
  if (unresolvedRelative(targets, dirs)) {
    return { ask: 'recursive delete of relative paths after a cd/pushd/popd whose target directory the hook cannot resolve' };
  }
  return null;
}

const FIND_SAFE_RUNNERS = new Set(['grep', 'egrep', 'cat', 'ls', 'stat', 'file', 'wc', 'head', 'tail', 'echo', 'printf', 'du', 'md5sum', 'sha256sum', 'basename', 'dirname']);

function checkFind(args, dirs, project) {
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
  const list = roots.length ? roots : ['.'];
  const bad = dangerousTarget(list, dirs, project);
  if (bad) return `find with -delete/-exec over a protected location (${bad})`;
  if (unresolvedRelative(list, dirs)) {
    return { ask: 'find with -delete/-exec on relative paths after a cd whose target directory the hook cannot resolve' };
  }
  return null;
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

function checkGit(args, dirs, protectedBranches) {
  const { dir, sub, rest } = parseGit(args);
  const repoDir = (d) => {
    if (!dir) return d;
    if (PWD_VAR.test(dir)) return d === null ? null : dir.replace(PWD_VAR, d);
    if (path.isAbsolute(dir)) return dir;
    return d === null ? null : path.resolve(d, dir);
  };
  const repoDirs = [...new Set(dirs.map(repoDir))];
  let branches = null;
  const currentBranches = () => (branches = branches || repoDirs.map((r) => (r ? kit.git(r, ['branch', '--show-current']) || null : null)));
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
    const dsts = refspecs.flatMap((r) => {
      const s = r.replace(/^\+/, '');
      const dst = s.includes(':') ? s.split(':')[1] : s;
      return /^(HEAD|@)$/.test(dst) ? currentBranches().map((b) => b || '') : [dst];
    });
    if (rest.includes('--mirror')) return 'git push --mirror force-updates every remote branch, including protected ones';
    if ((force || plusForce) && rest.some((a) => a === '--all' || a === '--branches')) return 'force-push of all branches, including protected ones';
    if (refspecs.some((r) => r.startsWith(':') && isProtected(r.slice(1))) || (del && dsts.some(isProtected))) {
      return 'deleting a protected remote branch';
    }
    if (force || plusForce) {
      if (dsts.some(isProtected)) return `force-push to a protected branch (${protectedBranches.join(', ')})`;
      if (dsts.includes('')) return 'force-push of HEAD whose branch could not be determined';
      if (!dsts.length) {
        const branch = currentBranches().find(isProtected);
        if (branch) return `force-push while on a protected branch (${branch})`;
        if (currentBranches().includes(null)) return 'force-push whose target branch could not be determined';
      }
    }
  }
  const optName = (a) => a.split('=')[0].slice(2);
  const abbrev = (a, full, min) => a.startsWith('--') && optName(a).length >= min && full.startsWith(optName(a));
  if (['diff', 'log', 'show'].includes(sub) && rest.some((a) => abbrev(a, 'output', 3) || abbrev(a, 'ext-diff', 3))) {
    return 'git --output/--ext-diff writes files or runs external programs';
  }
  const secret = gitSecretRead(sub, rest);
  if (secret) return `git ${sub} would print a secrets file (${secret}) to the model`;
  if (args.slice(0, args.indexOf(sub)).some((a) => a === '-c' || a.startsWith('--config-env'))) {
    return { ask: 'git -c overrides configuration (it can set pagers, hooks or aliases that run commands)' };
  }
  if (sub === 'clean' && rest.some((a) => /^-[a-zA-Z]*f/.test(a) || a === '--force') && rest.some((a) => /^-[a-zA-Z]*[xX]/.test(a))) {
    return { ask: 'git clean -x also deletes ignored files such as .env and local config' };
  }
  const ddash = rest.indexOf('--');
  const pathspecs = ddash >= 0 ? rest.slice(ddash + 1) : rest.filter((a) => !a.startsWith('-'));
  if (sub === 'checkout' && (rest.some((a) => a === '-f' || a === '--force') || pathspecs.some((p) => WHOLE_TREE.test(p)))) {
    return { ask: 'git checkout of the whole tree (or with --force) discards uncommitted changes' };
  }
  if (sub === 'switch' && rest.some((a) => a === '-f' || a === '--force' || a === '--discard-changes')) {
    return { ask: 'git switch --discard-changes/--force discards uncommitted changes' };
  }
  if (sub === 'restore' && pathspecs.some((p) => WHOLE_TREE.test(p))) {
    const staged = rest.some((a) => a === '--staged' || /^-[a-zA-Z]*S[a-zA-Z]*$/.test(a));
    const worktree = rest.some((a) => a === '--worktree' || /^-[a-zA-Z]*W[a-zA-Z]*$/.test(a));
    if (!staged || worktree) return { ask: 'git restore of the whole tree discards uncommitted changes' };
  }
  if (sub === 'stash' && ['drop', 'clear'].includes(rest[0])) {
    return { ask: `git stash ${rest[0]} permanently deletes stashed work` };
  }
  if (sub === 'reset' && rest.includes('--hard')) {
    if (repoDirs.includes(null)) return { ask: 'git reset --hard after a cd whose target directory the hook cannot resolve' };
    const branch = currentBranches().find(isProtected);
    if (branch) return { ask: `git reset --hard on protected branch "${branch}" discards uncommitted work` };
  }
  return null;
}

const GIT_READERS = new Set(['show', 'cat-file', 'diff', 'difftool', 'blame', 'annotate', 'grep']);

function gitSecretRead(sub, rest) {
  const patch = rest.some((a) => /^(-p|-u|--patch|--patch-with-stat|--patch-with-raw|-L.*)$/.test(a));
  if (!GIT_READERS.has(sub) && !(['log', 'whatchanged'].includes(sub) && patch)) return null;
  const positional = rest.filter((a) => !a.startsWith('-'));
  if (sub === 'grep' && !rest.some((a) => /^(-e|-f|--regexp|--file)(=|$)/.test(a)) && rest.indexOf('--') !== 0) positional.shift();
  return positional.find((a) => isSecretPath(a) || isSecretPath(a.slice(a.lastIndexOf(':') + 1))) || null;
}

function checkSecretRead(cmd, args) {
  if (!READERS.has(cmd)) return null;
  const hit = args.filter((a) => !a.startsWith('-')).find(isSecretPath);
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

function argVariants(args, alternatives) {
  let out = [[]];
  for (const a of args) {
    const options = alternatives.get(a) || [a];
    out = out.flatMap((prefix) => options.map((o) => [...prefix, o]));
    if (out.length > MAX_VARIANTS * MAX_VARIANTS) return null;
  }
  return out;
}

function strictest(hits) {
  const found = hits.filter(Boolean);
  return found.find((h) => typeof h === 'string' || h.deny) || found[0] || null;
}

function evaluate(command, cwd, project, protectedBranches, depth = 0) {
  const rawHit = checkRaw(command);
  if (rawHit) return { deny: rawHit };
  let pending = null;
  const consider = (hit) => {
    if (!hit) return false;
    const result = typeof hit === 'string' ? { deny: hit } : hit;
    if (result.deny) {
      pending = result;
      return true;
    }
    pending = pending || result;
    return false;
  };
  if (/(^|[\s;&|(`])(export\s+|env\s+|declare\s+-x\s+)?GIT_\w+=/.test(command) || (/\bgit\b/.test(command) && /(^|[\s;&|(`])(export\s+)?(PAGER|EDITOR|VISUAL|LESSOPEN)=/.test(command))) {
    consider({ ask: 'environment overrides for git (GIT_*, PAGER, EDITOR) can run arbitrary commands' });
  }
  if (depth < 3) {
    for (const inner of commandSubstitutions(command)) {
      if (consider(evaluate(inner, cwd, project, protectedBranches, depth + 1))) return pending;
    }
  }
  const vars = {};
  let dirs = Array.isArray(cwd) ? cwd : [cwd];
  for (const segment of splitSegments(command)) {
    if (collectAssignments(segment, vars)) consider({ ask: 'a variable takes too many values in one command for the hook to analyze' });
    const variants = segment.map((w) => expandVars(w, vars));
    if (variants.some((v) => v.truncated)) consider({ ask: 'a word combines too many variable values for the hook to analyze' });
    const words = variants.map((v) => v[v.length - 1]);
    const alternatives = new Map();
    words.forEach((w, k) => alternatives.set(w, [...new Set([...(alternatives.get(w) || []), ...variants[k]])]));
    const widen = (args) => args.flatMap((a) => alternatives.get(a) || [a]);
    const redirect = redirectedSecret(variants.flat());
    if (redirect) return { deny: `reading a secrets file (${redirect}) through input redirection would send its contents to the model` };
    const first = words.find((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) && !CD_PREFIXES.has(w));
    if (first && DIR_CHANGERS.has(first)) {
      const cdWords = words.slice(words.indexOf(first));
      const targets = cdWords.length > 1 ? cdWords.slice(1).flatMap((w, k) => (alternatives.get(w) || [w]).map((alt) => {
        const copy = [...cdWords];
        copy[k + 1] = alt;
        return copy;
      })) : [cdWords];
      dirs = [...new Set([...dirs, ...targets.flatMap((t) => dirs.map((d) => changeDir(t, d)))])];
      if (dirs.length > MAX_DIRS) {
        dirs = [...new Set([...dirs.slice(0, MAX_DIRS), null])];
        consider({ ask: 'too many directory changes in one command for the hook to analyze' });
      }
      continue;
    }
    for (const [cmd, ...args] of commandViews(words)) {
      const inner = inlineScript(cmd, args);
      if (inner && depth < 3 && consider(evaluate(inner, dirs, project, protectedBranches, depth + 1))) return pending;
      let hit = null;
      if (cmd === 'rm') hit = checkRm(widen(args), dirs, project);
      else if (cmd === 'find') hit = checkFind(widen(args), dirs, project);
      else if (cmd === 'git') {
        const all = argVariants(args, alternatives);
        hit = all ? strictest(all.map((a) => checkGit(a, dirs, protectedBranches))) : { ask: 'too many variable combinations in a git command for the hook to analyze' };
      }
      else if (cmd === 'chmod') hit = checkChmod(args);
      if (consider(hit) || consider(checkSecretRead(cmd, widen(args)))) return pending;
    }
  }
  return pending;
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
