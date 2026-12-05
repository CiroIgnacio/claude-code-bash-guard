# claude-code-bash-guard

A `PreToolUse` hook for [Claude Code](https://code.claude.com) that inspects every Bash command before it runs and blocks (or asks about) a short list of commands that are hard to undo. One file, plain Node, no dependencies.

## What it blocks

**Denied (exit code 2, Claude sees the reason):**

- `rm -r` aimed at `/`, a top-level directory, your home directory, the project root, or a parent of the project root. `rm -rf node_modules dist` is fine.
- `find` with `-delete` or `-exec <something destructive>` over those same locations.
- `git push --force` / `-f` / `--force-with-lease` / `+branch` to a protected branch (default `main`, `master`), and deleting a protected remote branch. A bare `git push --force` is judged by the branch you are currently on.
- `chmod -R 777` (and `a+rwx`).
- `curl ... | sh`, `wget ... | bash`, `bash <(curl ...)`, `bash -c "$(curl ...)"`, and piping a download into `python`/`node`/`perl`/`ruby`.
- Printing secret files to the model: `cat`, `head`, `grep`, etc. on `.env*` (but not `.env.example`/`.sample`/`.template`), `id_rsa`-style keys, `*.pem`, `*.key`, `.netrc`, `.pgpass`.
- Destructive database commands through CLIs: `DROP DATABASE/SCHEMA`, `TRUNCATE` via `psql`/`mysql`/`sqlite3`/etc., `dropdb`, `prisma migrate reset`, `manage.py flush`, `rails db:drop`.
- Shell writes to Claude Code's own configuration (`.claude/settings*.json`, `.claude/hooks`, `.claude/skills`, `.claude/agents`, `.mcp.json`), so the model cannot quietly remove this hook.
- `git diff/log/show --output=...` and `--ext-diff`.

**Ask (Claude Code prompts you instead of running):**

- `git reset --hard` while on a protected branch.
- `git clean -fdx` (deletes ignored files such as `.env`).
- `git -c ...`, `GIT_*=`, `PAGER=`/`EDITOR=` overrides (they can run arbitrary programs).

It looks through wrappers (`sudo`, `env`, `xargs`, `timeout`, `nice`, `nohup`, ...) and recurses into `bash -c`, `sh -c`, `eval`.

## Install

Requires Node and git on `PATH` (tested with Node 24).

```sh
# from the root of your project
mkdir -p .claude/hooks
cp guard-bash.js .claude/hooks/
cp -r lib .claude/hooks/
```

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
            "args": ["${CLAUDE_PROJECT_DIR}/.claude/hooks/guard-bash.js"],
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

199 checks (118 command cases in `tests/fixtures/guard-bash.cases.json` plus a few behavior checks), no dependencies. It creates throwaway git repos under your temp directory and removes them afterwards.

## Limitations

- This is a text matcher, not a shell parser. It uses a quote-aware splitter and regular expressions. Variables that hold command names, `base64 -d | sh`, scripts written to disk and run later, aliases, functions and unusual quoting can get past it.
- It is built to stop common accidents, not a determined person or a prompt-injected model trying to evade it. Do not treat it as a security boundary; use OS-level permissions, containers and backups for that.
- It only sees the Bash tool. Edits made with Claude Code's Write/Edit tools are not covered.
- Tested on Linux with Node 24. Windows and macOS are not tested.
- Expect some false positives (for example `cat server.key` in a project that really wants that) and false negatives. When it blocks something you really intend, run the command yourself.

## License

MIT, see [LICENSE](LICENSE).

Part of Hookyard, the full kit for web projects: https://hookyard.gumroad.com/l/ueigj
