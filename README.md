# opencode-autotitle

An [OpenCode](https://opencode.ai) V2 plugin that keeps the status emoji on
session titles current, so a session list tells you at a glance what is running,
done, blocked or shipped.

```
🚧 Fix login timeout                 working
✅ Audit routes                      subagent finished
⏸️ Audit routes                      subagent failed / waiting
📣 PR #12, #14: Fix login timeout    PRs open
🚀 PR #12, #14: Fix login timeout    all PRs merged (verified with gh)
```

## Install

Add it to the `plugins` list in `opencode.json`:

```jsonc
{
  "plugins": [
    "@rahulsharma0810/opencode-autotitle"
    // with options:
    // ["@rahulsharma0810/opencode-autotitle", { "sweepMinutes": 10, "logLevel": "warn" }]
  ]
}
```

Or drop `index.js` into `~/.config/opencode/plugins/opencode-autotitle.js`.
No dependencies; needs Node 20+. The PR-merge check needs the
[GitHub CLI](https://cli.github.com) (`gh`) logged in; everything else works
without it.

## Rules

| Session | What happens |
|---|---|
| Parent | Gets 🚧 once, on the first turn once it has a real title. After that only a verified merge changes it (📣 → 🚀). Never ✅/⏸️ from idleness. |
| Child (subagent, operator-child) | turn starts 🚧, succeeds ✅, fails ⏸️. |
| Workflow agent | Title is the bare agent name; the first stamp adds a label from the first user message (`🚧 general: Review src/foo.ts`), then like a child. |
| 📣 with `PR #N` | `gh pr view N` at start, after its turns and every `sweepMinutes`. All merged → 🚀. |

Hands off, always: a title you rename yourself is never touched again; an emoji
the plugin did not write (set by you or an agent) is protected, except ✅ → 🚧
when a child resumes and 📣 → 🚀 on a verified merge; placeholder titles
(`New session - <date>`) are skipped until a real one exists.

## Configuration

Precedence, highest first: **plugin entry options** > **`~/.config/opencode/opencode-autotitle.json`**
(optional, same keys, path override `OPENCODE_AUTOTITLE_CONFIG`) > **environment** > **defaults**.
Each key is validated on its own. An invalid value logs one warning and the next
source is used. The plugin never throws.

| Option | Env | Default | Meaning |
|---|---|---|---|
| `disabled` | `OPENCODE_AUTOTITLE_DISABLED` | `false` | Turn the plugin off. |
| `emoji` | — | `{progress:"🚧", complete:"✅", pr:"📣", merged:"🚀", blocked:"⏸️", archived:"📦"}` | Emoji written to titles; give any subset. One emoji each. The defaults (and legacy 🎫 for `pr`) are still recognised when reading, so agent-written titles stay protected. |
| `sweepMinutes` | `OPENCODE_AUTOTITLE_SWEEP_MINUTES` | `5` | Periodic PR-merge sweep over 📣 sessions. `0` = off. Range 0–1440. |
| `prMergeCheck` | `OPENCODE_AUTOTITLE_PR_CHECK` | `true` | `false` never runs `gh` and never sweeps. |
| `ghPath` | `OPENCODE_AUTOTITLE_GH` | `"gh"` | `gh` binary. |
| `ghTimeoutMs` | `OPENCODE_AUTOTITLE_GH_TIMEOUT_MS` | `20000` | Hard timeout per `gh` call (1000–600000); the process is killed. |
| `logLevel` | `OPENCODE_AUTOTITLE_LOG_LEVEL` | `"info"` | `off` · `error` · `warn` · `info` · `debug`. `OPENCODE_AUTOTITLE_DEBUG=1` is shorthand for `debug` at the env tier. |
| `logFile` | `OPENCODE_AUTOTITLE_LOG_FILE` | `$XDG_STATE_HOME/opencode-autotitle/autotitle.log` (else `~/.local/state/…`, else the temp dir) | Log file. If it cannot be written (read-only home, container), logging falls back to `<tmpdir>/opencode-autotitle/autotitle.log`. |
| `logMaxBytes` | `OPENCODE_AUTOTITLE_LOG_MAX_BYTES` | `262144` | Rotates to `<file>.1` at this size, so disk use stays under about 2×. |

Example `~/.config/opencode/opencode-autotitle.json`:

```json
{ "sweepMinutes": 10, "emoji": { "progress": "🔧" }, "logLevel": "warn" }
```

### Several instances

OpenCode loads a plugin once per project location, so one server can run several
instances that see the same events. They share a process-wide claim, so each
event, each sweep and the startup line is handled once.

### Logging

On by default and small: one redacted startup line (home directory shown as `~`,
token-looking strings removed), one `INFO` line per title change, `WARN`/`ERROR`
for problems. Repeated problems (gh missing, a session directory that does not
exist on this machine, gh not authenticated, gh timeout) are logged once, not on
every sweep.

```
2026-12-07T17:02:11.402Z INFO  opencode-autotitle 1.0.0 enabled: emoji=🚧✅📣🚀⏸️📦 prMergeCheck=on(default) sweep=5m(default) ghTimeoutMs=20000(default) logLevel=info(default) configFile=none node=v26.14.0 pid=4242
2026-12-07T17:03:40.118Z INFO  ses_abc "Plan mode bug" -> "🚧 Plan mode bug"
2026-12-07T17:08:11.900Z WARN  PR check skipped: session directory "/Users/x/repo" does not exist on this machine
```

## Development

```sh
npm test      # node --test test/*.test.mjs (gh is stubbed by test/fixtures/bin/gh)
```

Tests run against temp directories only and need no network or real `gh`.

## License

MIT
