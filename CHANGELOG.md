# Changelog

## 1.0.1 — 2026-12-07

### Fixed
- OpenCode loads a plugin once per project location, so one server ran several
  instances that each handled every event: every title change was written and
  logged 2-3 times and each sweep ran `gh` several times. Instances now share a
  process-wide claim: one handles an event, one runs a sweep, one logs the
  startup line (the others log theirs at debug). A claim held by a closed
  instance never blocks its successor, so hot reload still works.
- A read-only or missing state directory (containers, HassOS) now falls back
  quietly to `<tmpdir>/opencode-autotitle/autotitle.log` instead of switching
  file logging off.
- README: the config key is `plugins` (not `plugin`).

### Added
- `pid=` in the startup line.

## 1.0.0 — 2026-12-07

First packaged release. Behaviour of the title rules is unchanged from the
loose `opencode-autotitle.js` that has run since 2026-11-24; the changes below
are operational.

### Added
- Options with validation: `disabled`, `emoji`, `sweepMinutes`, `prMergeCheck`,
  `ghPath`, `ghTimeoutMs`, `logLevel`, `logFile`, `logMaxBytes`.
- Precedence: plugin entry options > `~/.config/opencode/opencode-autotitle.json`
  > `OPENCODE_AUTOTITLE_*` env > defaults. Invalid values log one line and fall
  back to the next source; the plugin never throws.
- Configurable status emoji set (default 🚧 ✅ 📣 🚀 ⏸️ 📦). Default emoji and the
  legacy 🎫 are still recognised when reading titles.
- Default-on logging to a size-bounded file
  (`~/.local/state/opencode-autotitle/autotitle.log`, rotates to `.1`), one
  redacted startup line, one line per title change. `logLevel: "debug"` (or
  `OPENCODE_AUTOTITLE_DEBUG=1`) is verbose.
- Timeout on every `gh` call; `gh` missing, directory missing, not authenticated,
  timeout and "no PR" are told apart and warned about once, not on every sweep.
- Tests (`node --test`) with a stubbed `gh`, GitHub Actions CI.

### Fixed
- Cleanup now clears the first-sweep timer and the event-stream backoff timer,
  kills in-flight `gh` processes, and a torn-down instance can no longer write
  titles (hot reload could previously start a sweep from a dead instance).
- A missing session directory no longer reaches `gh` (Node reports it as a
  misleading `ENOENT`).
- Overlapping sweeps are skipped.

### Changed
- Failures were silent unless `OPENCODE_AUTOTITLE_DEBUG` was set; warnings and
  errors are now always logged to the file.
