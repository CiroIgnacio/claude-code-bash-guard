# claude-code-bash-guard

A `PreToolUse` hook for [Claude Code](https://code.claude.com) that inspects every Bash command before it runs and blocks (or asks about) a short list of commands that are hard to undo. One file, plain Node, no dependencies.

## What it blocks

**Denied (exit code 2, Claude sees the reason):**

- `rm -r` aimed at `/`, a top-level directory, your home directory, the project root, or a parent of the project root. `rm -rf node_modules dist` is fine.
- `find` with `-delete` or `-exec <something destructive>` over those same locations.
- `rm -r` after a `cd`/`pushd` in the same command (`cd / && rm -rf usr`, `cd .. && rm -rf my-project`): relative targets are checked against the starting directory and every directory the command may have changed into, because a `cd` can fail or run in a subshell.
- `git push --force` / `-f` / `--force-with-lease` / `+branch` to a protected branch (default `main`, `master`), and deleting a protected remote branch. A bare `git push --force`, and `HEAD`/`@` as the target (`git push -f origin HEAD`), are resolved to the branch you are currently on. `git push --mirror` and `git push --all --force` are also denied.
- `chmod -R 777` (and `a+rwx`).
- `curl ... | sh`, `wget ... | bash`, `bash <(curl ...)`, `bash -c "$(curl ...)"`, and piping a download into `python`/`node`/`perl`/`ruby`.
- Printing secret files to the model: `cat`, `head`, `grep`, etc. on `.env*` (but not `.env.example`/`.sample`/`.template`), `id_rsa`-style keys, `*.pem`, `*.key`, `.netrc`, `.pgpass`. This includes quoted, `$'...'`-escaped, glob and brace forms (`$'\x2eenv'`, `.env*`, `.e?v`, `.{e,x}nv`), a variable assigned in the same command (`f=.env; cat $f`), input redirection (`< .env`, `$(<.env)`) and command substitution inside quotes (`"$(cat .env)"`). A word with more than 64 brace combinations is treated as a secret read, because the hook will not expand it.
- Git commands that print a secret file: `git show HEAD:.env`, `git show :.env`, `git cat-file -p`, `git diff --no-index /dev/null .env`, `git blame .env`, `git grep ... -- .env`, `git log -p -- .env`.
- Destructive database commands through CLIs: `DROP DATABASE/SCHEMA`, `TRUNCATE` via `psql`/`mysql`/`sqlite3`/etc., `dropdb`, `prisma migrate reset`, `manage.py flush`, `rails db:drop`.
- Shell writes to Claude Code's own configuration (`.claude/settings*.json`, `.claude/hooks`, `.claude/skills`, `.claude/agents`, `.mcp.json`), so the model cannot quietly remove this hook.
- `git diff/log/show --output=...` and `--ext-diff`.

**Ask (Claude Code prompts you instead of running):**

- `git reset --hard` while on a protected branch.
- `git clean -fdx` (deletes ignored files such as `.env`).
- `git -c ...`, `GIT_*=`, `PAGER=`/`EDITOR=` overrides (they can run arbitrary programs).
- Discarding uncommitted work: `git checkout -- .`, `git checkout .`, `git checkout -f`, `git restore .`, `git switch --discard-changes`, `git stash drop`, `git stash clear`. Scoped forms such as `git checkout main`, `git checkout -- src/app.ts` and `git restore --staged .` are allowed.
- A recursive `rm` or `find -delete` on a relative path after a `cd` the hook cannot resolve (`cd "$DIR" && rm -rf build`, `cd -`, `popd`).

When one command contains both, a deny always wins over an ask.

It looks through wrappers (`sudo`, `env`, `xargs`, `timeout`, `nice`, `nohup`, ...) and recurses into `bash -c`, `sh -c`, `eval` and `$(...)`.

## Install

Requires Node and git on `PATH` (tested with Node 20, 22 and 24 on Linux).

```sh
# from the root of your project
mkdir -p .claude/hooks
cp guard-bash.cjs .claude/hooks/
cp -r lib .claude/hooks/
```

The `.cjs` extension is on purpose: many web projects set `"type": "module"` in `package.json` (the Vite default), and Node would refuse to load a CommonJS `.js` hook there.

Add this to `.claude/settings.json` (merge it with what you already have):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "node",
            "args": ["${CLAUDE_PROJECT_DIR}/.claude/hooks/guard-bash.cjs"],
            "timeout": 10,
            "onFailure": "block"
          }
        ]
      }
    ]
  }
}
```

`onFailure: "block"` makes Claude Code block the command if the hook crashes or times out, instead of letting it through. The hook itself also exits 2 on unparseable input.

Optional: choose which branches count as protected in `.claude/kit.json`:

```json
{ "protectedBranches": ["main", "master", "release"] }
```

## Run the tests

```sh
node tests/run.js
```

401 checks (242 command cases in `tests/fixtures/guard-bash.cases.json`, a check that every deny explains itself, behavior checks, and the hook loaded from a temporary `"type": "module"` project), no dependencies. It creates throwaway git repos under your temp directory and removes them afterwards.

## Limitations

- This is a text matcher, not a shell parser. It uses a quote-aware splitter and regular expressions. Variables that hold command names, `base64 -d | sh`, scripts written to disk and run later, aliases, functions and unusual quoting can get past it.
- Secret files can still be read in ways a text matcher cannot close without blocking normal work: programs that open the file themselves (`python -c "print(open('.env').read())"`, `node -e`, `npm run` scripts), copy then read (`cp .env x && cat x`), load then print (`source .env && echo $DB_PASSWORD`, `env`), recursive search (`grep -r password .`), and history that already contains a committed secret (`git log -p` without a path). Keep real secrets out of the working tree.
- Variables are only followed when they are assigned in the same command; `rm -rf "$DIR"/*` with `DIR` set elsewhere is not resolved. `git clean -fd` without `-x` is not asked about.
- It is built to stop common accidents, not a determined person or a prompt-injected model trying to evade it. Do not treat it as a security boundary; use OS-level permissions, containers and backups for that.
- It only sees the Bash tool. Edits made with Claude Code's Write/Edit tools are not covered.
- Tested on Linux with Node 20, 22 and 24. Windows and macOS are not tested.
- Expect some false positives (for example `cat server.key` in a project that really wants that) and false negatives. When it blocks something you really intend, run the command yourself.

## License

MIT, see [LICENSE](LICENSE).

## Full web workflow kit

This repository is complete on its own. The same guard is also part of Hookyard's Claude Code kit for web projects, a separate paid product (USD 15, single license) that adds the rest of a project setup:

| | This repo (free, MIT) | Hookyard kit |
|---|---|---|
| Hooks | 1 (`guard-bash`) | 6 (`guard-bash`, `protect-files`, `format-on-edit`, `stop-check`, `prompt-secret-scan`, `session-context`) |
| Skills (slash commands) | - | 13 (`/ship-check`, `/security-pass`, `/a11y-audit`, `/perf-budget`, ...) |
| Subagents | - | 7 |
| `CLAUDE.md` templates | - | 9 (7 stacks + global + generic) |
| Installer | copy 2 files | stack detection, `--dry-run`, never overwrites, clean uninstall |
| Automated tests | 401 | 819 |

Details and sample runs: https://hookyard.gumroad.com/l/claude-code-kit

No refunds on digital downloads, which is why the guard and its tests are public: read and run them before deciding.
