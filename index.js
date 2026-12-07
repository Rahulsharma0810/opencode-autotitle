// opencode-autotitle — OpenCode V2 plugin
//
// Keeps the status emoji on session titles current. Titles look like
// "<emoji> <topic>" or "📣 PR #12, #14: <topic>".
//
// Rules
//   Parent sessions   renamed ONCE: the first time a turn runs and the title has
//                     no status emoji yet, 🚧 is added. After that only a
//                     verified PR merge (📣 -> 🚀) changes it. A parent never
//                     gets ✅/⏸️ from idleness.
//   Child sessions    subagents (parentID) and OpenChamber operator-children
//                     (metadata.openchamber.kind = "operator-child"):
//                     turn starts -> 🚧, succeeds -> ✅, fails -> ⏸️.
//   Workflow agents   metadata.openchamber.kind = "workflow-agent". Their title
//                     is just the agent name ("general"), so the first stamp
//                     also adds a label from the first user message:
//                     "🚧 general: Review src/foo.ts". Then like children.
//   Merged PRs        any session titled 📣 with "PR #N" numbers is checked with
//                     `gh pr view` (at start, every N minutes, and after its
//                     turns). All PRs MERGED -> 🚀. Can be turned off.
//
// Hands off, always
//   - A user rename is kept: the plugin remembers the topic it saw (without the
//     emoji and the "PR #N:" prefix). If the topic differs later, the session is
//     frozen and never touched again. Changing only the emoji / PR list (what
//     agents do) is not a rename.
//   - An emoji the plugin did not write is protected (📣 🚀 ⏸️ ✅ 📦 set by an
//     agent or the user), except: ✅ -> 🚧 when a child starts a new turn, and
//     📣 -> 🚀 on a verified merge.
//   - Placeholder titles ("New session - <date>") are skipped until a real
//     title exists.
//
// V2 shape: default export `{ id, setup(ctx) }`; events from
// `ctx.event.subscribe`, titles via `ctx.session.get/update`, state in
// `ctx.storage` (falls back to memory); setup returns the cleanup function.
// Hooks never throw. Works with no config file and no environment.
//
// Configuration, highest precedence first (each key is validated on its own; an
// invalid value is logged and the next source is used):
//   1. plugin entry options   ["opencode-autotitle", { ...options }]
//   2. ~/.config/opencode/opencode-autotitle.json   (optional, same keys)
//   3. environment variables  OPENCODE_AUTOTITLE_*
//   4. built-in defaults
//
//   option          env                                default
//   disabled        OPENCODE_AUTOTITLE_DISABLED        false
//   emoji           (options / file only)              🚧 ✅ 📣 🚀 ⏸️ 📦
//   sweepMinutes    OPENCODE_AUTOTITLE_SWEEP_MINUTES   5   (0 = no periodic sweep)
//   prMergeCheck    OPENCODE_AUTOTITLE_PR_CHECK        true
//   ghPath          OPENCODE_AUTOTITLE_GH              "gh"
//   ghTimeoutMs     OPENCODE_AUTOTITLE_GH_TIMEOUT_MS   20000
//   logLevel        OPENCODE_AUTOTITLE_LOG_LEVEL       "info" (off|error|warn|info|debug)
//   logFile         OPENCODE_AUTOTITLE_LOG_FILE        ~/.local/state/opencode-autotitle/autotitle.log
//   logMaxBytes     OPENCODE_AUTOTITLE_LOG_MAX_BYTES   262144
//   OPENCODE_AUTOTITLE_DEBUG=1 is shorthand for logLevel "debug" (env tier).
//   OPENCODE_AUTOTITLE_CONFIG overrides the config file path.

import { execFile } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const VERSION = "1.0.1"

const DEFAULT_EMOJI = {
  progress: "🚧",
  complete: "✅",
  pr: "📣",
  merged: "🚀",
  blocked: "⏸️",
  archived: "📦",
}
const ROLES = Object.keys(DEFAULT_EMOJI)

// Earlier revisions used 🎫 for "PR created".
const LEGACY_PR = "🎫"

const PLACEHOLDER = /^(new session|child session)\b.*\d{4}-\d{2}-\d{2}t/i
const PR_PREFIX = /^PR\s+(#\d+(?:\s*,\s*#\d+)*)\s*:\s*/i

const LEVELS = { off: 0, error: 1, warn: 2, info: 3, debug: 4 }
const KNOWN_KEYS = new Set(["disabled", "emoji", "sweepMinutes", "prMergeCheck", "ghPath", "ghTimeoutMs", "logLevel", "logFile", "logMaxBytes"])

// U+FE0F is a distinct code point, so ⏸️ is two entries. Compare on the bare
// form on both sides rather than matching one spelling.
const bare = (s) => Array.from(s ?? "").filter((c) => c !== "️").join("")

const graphemes = (() => {
  try {
    const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" })
    return (s) => Array.from(seg.segment(s), (x) => x.segment)
  } catch {
    return (s) => Array.from(s)
  }
})()

// ---------------------------------------------------------------- configuration

const homeDir = () => {
  try {
    return os.homedir() || ""
  } catch {
    return ""
  }
}

const DEFAULTS = {
  disabled: false,
  emoji: DEFAULT_EMOJI,
  sweepMinutes: 5,
  prMergeCheck: true,
  ghPath: "gh",
  ghTimeoutMs: 20_000,
  logLevel: "info",
  logFile: null, // resolved lazily, see defaultLogFile()
  logMaxBytes: 256 * 1024,
}

function defaultLogFile(env = process.env) {
  const home = homeDir()
  const base = env.XDG_STATE_HOME || (home ? path.join(home, ".local", "state") : os.tmpdir())
  return path.join(base, "opencode-autotitle", "autotitle.log")
}

const BOOL_TEXT = { 1: true, true: true, yes: true, on: true, 0: false, false: false, no: false, off: false }

// Each validator returns { ok: true, value } or { ok: false, why }.
const VALIDATORS = {
  disabled: bool,
  prMergeCheck: bool,
  sweepMinutes: (v) => num(v, 0, 1440),
  ghTimeoutMs: (v) => num(v, 1000, 600_000, true),
  logMaxBytes: (v) => num(v, 1024, 64 * 1024 * 1024, true),
  logLevel: (v) =>
    typeof v === "string" && v.trim().toLowerCase() in LEVELS
      ? { ok: true, value: v.trim().toLowerCase() }
      : { ok: false, why: `expected one of ${Object.keys(LEVELS).join("|")}` },
  ghPath: str,
  logFile: str,
  emoji: (v) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return { ok: false, why: "expected an object" }
    const out = {}
    const bad = []
    for (const [role, value] of Object.entries(v)) {
      if (!ROLES.includes(role)) bad.push(`unknown role "${role}"`)
      else if (!validEmoji(value)) bad.push(`${role}: expected a single emoji`)
      else out[role] = value.trim()
    }
    return { ok: true, value: out, why: bad.length ? bad.join("; ") : undefined }
  },
}

function bool(v) {
  if (typeof v === "boolean") return { ok: true, value: v }
  const k = String(v).trim().toLowerCase()
  return typeof v !== "object" && k in BOOL_TEXT ? { ok: true, value: BOOL_TEXT[k] } : { ok: false, why: "expected true/false" }
}
function num(v, min, max, integer = false) {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v
  if (typeof n !== "number" || !Number.isFinite(n)) return { ok: false, why: "expected a number" }
  if (n < min || n > max) return { ok: false, why: `expected ${min}..${max}` }
  return { ok: true, value: integer ? Math.round(n) : n }
}
function str(v) {
  return typeof v === "string" && v.trim() ? { ok: true, value: v.trim() } : { ok: false, why: "expected a non-empty string" }
}
function validEmoji(v) {
  if (typeof v !== "string") return false
  const t = v.trim()
  if (!t || /[\s\p{L}\p{N}]/u.test(t)) return false
  return graphemes(t).length === 1
}

const ENV_KEYS = {
  disabled: "OPENCODE_AUTOTITLE_DISABLED",
  sweepMinutes: "OPENCODE_AUTOTITLE_SWEEP_MINUTES",
  prMergeCheck: "OPENCODE_AUTOTITLE_PR_CHECK",
  ghPath: "OPENCODE_AUTOTITLE_GH",
  ghTimeoutMs: "OPENCODE_AUTOTITLE_GH_TIMEOUT_MS",
  logLevel: "OPENCODE_AUTOTITLE_LOG_LEVEL",
  logFile: "OPENCODE_AUTOTITLE_LOG_FILE",
  logMaxBytes: "OPENCODE_AUTOTITLE_LOG_MAX_BYTES",
}

function readConfigFile(env, warnings) {
  const file = env.OPENCODE_AUTOTITLE_CONFIG || path.join(homeDir() || ".", ".config", "opencode", "opencode-autotitle.json")
  let text
  try {
    text = fs.readFileSync(file, "utf8")
  } catch (err) {
    if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") warnings.push(`config file ${file}: cannot read (${err?.code ?? err?.message}); ignored`)
    return { file, values: {}, found: false }
  }
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("top level must be an object")
    return { file, values: parsed, found: true }
  } catch (err) {
    warnings.push(`config file ${file}: invalid JSON (${err?.message}); ignored`)
    return { file, values: {}, found: true }
  }
}

// Never throws. Returns { config, warnings, sources }.
function loadConfig(options, env = process.env) {
  const warnings = []
  const opts = options && typeof options === "object" && !Array.isArray(options) ? options : {}
  if (options != null && opts !== options) warnings.push("plugin options: expected an object; ignored")
  const file = readConfigFile(env, warnings)

  const envValues = {}
  for (const [key, name] of Object.entries(ENV_KEYS)) if (env[name] !== undefined && env[name] !== "") envValues[key] = env[name]
  if (envValues.logLevel === undefined && BOOL_TEXT[String(env.OPENCODE_AUTOTITLE_DEBUG ?? "").trim().toLowerCase()] === true) envValues.logLevel = "debug"

  const tiers = [
    ["options", opts],
    ["config file", file.values],
    ["env", envValues],
  ]
  for (const [name, values] of tiers) {
    if (name === "env") continue
    for (const key of Object.keys(values)) if (!KNOWN_KEYS.has(key)) warnings.push(`${name}: unknown option "${key}" ignored`)
  }

  const config = {}
  const sources = {}
  for (const key of KNOWN_KEYS) {
    let chosen
    for (const [name, values] of tiers) {
      if (values[key] === undefined) continue
      const r = VALIDATORS[key](values[key])
      if (!r.ok) {
        warnings.push(`${name}: invalid ${key} (${r.why}); trying next source`)
        continue
      }
      if (r.why) warnings.push(`${name}: ${key}: ${r.why}; ignored those entries`)
      chosen = { name, value: r.value }
      break
    }
    if (key === "emoji") {
      // Emoji merge per role: options > file > defaults.
      const merged = { ...DEFAULT_EMOJI }
      for (const [name, values] of [...tiers].reverse()) {
        if (name === "env" || values.emoji === undefined) continue
        const r = VALIDATORS.emoji(values.emoji)
        if (r.ok) Object.assign(merged, r.value)
      }
      config.emoji = merged
      sources.emoji = chosen ? chosen.name : "default"
      continue
    }
    config[key] = chosen ? chosen.value : DEFAULTS[key]
    sources[key] = chosen ? chosen.name : "default"
  }
  if (!config.logFile) config.logFile = defaultLogFile(env)
  // gh timeout: logged as seconds in the startup line only; keep ms internally.
  return { config, warnings, sources, configFile: file.found ? file.file : null }
}

// ----------------------------------------------------------------------- logging

function redactor(env = process.env) {
  const home = homeDir()
  return (text) => {
    let s = String(text)
    if (home && home !== "/") s = s.split(home).join("~")
    return s
      .replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{8,}/g, "<redacted>")
      .replace(/\b(Bearer|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 <redacted>")
      .replace(/\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|KEY)[A-Z0-9_]*)=\S+/g, "$1=<redacted>")
  }
}

// Size-bounded file logger: when the file passes maxBytes it is moved to
// "<file>.1" (replacing the old one), so disk use stays under ~2x maxBytes.
// Never throws; after a failed write it stops using the file and says so once.
function makeLogger({ level = "info", file, maxBytes = DEFAULTS.logMaxBytes, stderr = false, env = process.env, now = () => new Date() } = {}) {
  let threshold = LEVELS[level] ?? LEVELS.info
  const redact = redactor(env)
  let target = file
  let fileOk = Boolean(file) && threshold > 0
  let fileFailed = false
  let ensured = false
  let triedFallback = false
  const once = new Set()

  const write = (lvl, msg) => {
    if (LEVELS[lvl] > threshold) return
    const line = `${now().toISOString()} ${lvl.toUpperCase().padEnd(5)} ${redact(msg).replace(/\s*\n\s*/g, " ⏎ ")}\n`
    if (stderr) {
      try {
        process.stderr.write(`[autotitle] ${line}`)
      } catch {}
    }
    if (!fileOk) return
    try {
      if (!ensured) {
        fs.mkdirSync(path.dirname(target), { recursive: true })
        ensured = true
      }
      let size = 0
      try {
        size = fs.statSync(target).size
      } catch {}
      if (size + line.length > maxBytes) {
        try {
          fs.renameSync(target, `${target}.1`)
        } catch {
          fs.truncateSync(target, 0)
        }
      }
      fs.appendFileSync(target, line)
    } catch (err) {
      // Read-only or missing state dir (containers, HassOS): quietly fall back
      // to the temp dir once; if that fails too, file logging is off.
      if (!triedFallback) {
        triedFallback = true
        try {
          const alt = path.join(os.tmpdir(), "opencode-autotitle", "autotitle.log")
          if (alt !== target) {
            target = alt
            ensured = false
            return write(lvl, msg)
          }
        } catch {}
      }
      fileOk = false
      if (!fileFailed) {
        fileFailed = true
        try {
          process.stderr.write(`[autotitle] cannot write log file (${err?.code ?? err?.message}); file logging off\n`)
        } catch {}
      }
    }
  }
  const log = (lvl) => (msg) => write(lvl, msg)
  return {
    error: log("error"),
    warn: log("warn"),
    info: log("info"),
    debug: log("debug"),
    // Log at most once per key for the life of this logger (bounded).
    once(lvl, key, msg) {
      if (once.has(key)) return
      if (once.size >= 500) once.clear()
      once.add(key)
      write(lvl, msg)
    },
    setLevel: (l) => void (threshold = LEVELS[l] ?? threshold),
    redact,
  }
}

// ----------------------------------------------------------------------- titles

// Emoji vocabulary for a config: what we write, and which glyphs count as a
// status emoji when reading (configured + default + legacy, per role).
function makeVocab(emoji) {
  const roleSet = Object.fromEntries(ROLES.map((r) => [r, new Set([bare(emoji[r]), bare(DEFAULT_EMOJI[r]), ...(r === "pr" ? [LEGACY_PR] : [])])]))
  const all = new Set(ROLES.flatMap((r) => [...roleSet[r]]))
  const is = (glyph, role) => glyph != null && roleSet[role].has(bare(glyph))
  return { emoji, all, is, legacyPr: LEGACY_PR }
}

// Split "<emoji> rest" into its parts; emoji is null when there is none.
function splitStatus(title, vocab) {
  const trimmed = (title ?? "").trim()
  if (!trimmed) return { emoji: null, rest: "" }
  const [first, ...others] = graphemes(trimmed)
  const rest = others.join("").trim()
  if (vocab.is(first, "pr") && bare(first) === vocab.legacyPr) return { emoji: vocab.emoji.pr, rest }
  if (vocab.all.has(bare(first))) return { emoji: first, rest }
  return { emoji: null, rest: trimmed }
}

// emoji, rest (after emoji), prs (["12","14"]), topic (rest without "PR #N:").
function parseTitle(title, vocab) {
  const { emoji, rest } = splitStatus(title, vocab)
  const m = PR_PREFIX.exec(rest)
  const prs = m ? Array.from(m[1].matchAll(/#(\d+)/g), (x) => x[1]) : []
  const topic = m ? rest.slice(m[0].length).trim() : rest
  return { emoji, rest, prs, topic }
}

const unwrap = (value) =>
  value && typeof value === "object" && !Array.isArray(value) && "data" in value && !("id" in value) ? value.data : value

const eventProps = (event) => event?.data ?? event?.properties ?? {}

// execution.started -> succeeded | failed | interrupted. Idle also fires after
// aborts and errors, so it is not used.
const PHASES = {
  "session.execution.started": "started",
  "session.execution.succeeded": "succeeded",
  "session.execution.failed": "failed",
  "session.execution.interrupted": "interrupted",
}

function metaOf(session) {
  let meta = session?.metadata
  if (typeof meta === "string") {
    try {
      meta = JSON.parse(meta)
    } catch {
      meta = undefined
    }
  }
  return meta?.openchamber
}

function classify(session) {
  const oc = metaOf(session)
  if (oc?.kind === "workflow-agent") return "workflow"
  if (session?.parentID || oc?.kind === "operator-child" || oc?.parentID) return "child"
  return "parent"
}

// A short label from the first user message of a session.
function labelFrom(messages) {
  const list = Array.isArray(messages) ? messages : (messages?.data ?? [])
  const first = list.find((m) => m?.type === "user" || m?.role === "user")
  let text = first?.text
  if (typeof text !== "string") {
    const parts = first?.content ?? first?.parts
    if (Array.isArray(parts)) text = parts.map((p) => p?.text ?? "").join(" ")
  }
  const line = (text ?? "")
    .split("\n")
    .map((l) => l.replace(/[`*_#>]/g, "").replace(/\s+/g, " ").trim())
    .find(Boolean)
  if (!line) return ""
  return line.length > 48 ? `${line.slice(0, 47).trimEnd()}…` : line
}

const clip = (s, n = 80) => {
  const t = String(s ?? "")
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}
const errText = (err) => String(err?.message ?? err).split("\n")[0]

// -------------------------------------------------------------------- gh lookup

// Resolves { state } (OPEN/MERGED/CLOSED), or { skip: "gh-missing"|"dir-missing"|
// "no-pr"|"timeout"|"auth"|"error", detail }. Never rejects.
function makeGh({ ghPath, timeoutMs, log, env = process.env, children = new Set() }) {
  const merged = new Set() // "dir#n": merged PRs never need re-checking
  let closing = false
  const isDir = (dir) => {
    try {
      return fs.statSync(dir).isDirectory()
    } catch {
      return false
    }
  }
  const prState = (dir, n) =>
    new Promise((resolve) => {
      const key = `${dir}#${n}`
      if (merged.has(key)) return resolve({ state: "MERGED" })
      if (typeof dir !== "string" || !dir || !isDir(dir)) {
        log.once("warn", `dir:${dir}`, `PR check skipped: session directory "${dir}" does not exist on this machine`)
        return resolve({ skip: "dir-missing" })
      }
      let child
      try {
        child = execFile(
          ghPath,
          ["pr", "view", n, "--json", "state", "-q", ".state"],
          { cwd: dir, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 64 * 1024, windowsHide: true, env: { ...env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" } },
          (err, out, errOut) => {
            children.delete(child)
            if (closing) return resolve({ skip: "closed" })
            if (!err) {
              const state = String(out).trim()
              if (state === "MERGED") merged.add(key)
              return resolve({ state })
            }
            const msg = `${errText(err)} ${String(errOut ?? "").split("\n")[0]}`.trim()
            if (err.code === "ENOENT") {
              log.once("warn", "gh-missing", `PR merge check disabled: "${ghPath}" not found (install GitHub CLI or set ghPath / prMergeCheck=false)`)
              return resolve({ skip: "gh-missing", detail: msg })
            }
            if (err.killed || err.signal === "SIGKILL" || err.code === "ETIMEDOUT") {
              log.once("warn", `timeout:${dir}`, `gh pr view timed out after ${timeoutMs}ms in ${dir}`)
              return resolve({ skip: "timeout", detail: msg })
            }
            if (/auth login|not logged in|GH_TOKEN|authentication/i.test(msg)) {
              log.once("warn", "gh-auth", `gh is not authenticated; PR merge check cannot run (${clip(msg, 120)})`)
              return resolve({ skip: "auth", detail: msg })
            }
            if (/no pull requests? found|could not resolve to a pull request|no open pull requests/i.test(msg)) {
              log.debug(`gh pr view ${n} in ${dir}: no such PR`)
              return resolve({ skip: "no-pr", detail: msg })
            }
            log.debug(`gh pr view ${n} in ${dir}: ${msg}`)
            resolve({ skip: "error", detail: msg })
          },
        )
        children.add(child)
      } catch (err) {
        log.warn(`gh spawn failed: ${errText(err)}`)
        resolve({ skip: "error", detail: errText(err) })
      }
    })
  const close = () => {
    closing = true
    for (const c of children) {
      try {
        c.kill("SIGKILL")
      } catch {}
    }
    children.clear()
  }
  return { prState, children, close }
}

// ------------------------------------------------------------------------ plugin

const noop = () => {}

// OpenCode loads a plugin once per location (project directory), so one server
// can run several instances that all see the same event stream. They share this
// process-wide registry so one event is handled, and one sweep run, only once.
// A claim held by a closed instance (hot reload) never blocks its successor.
const shared = (globalThis[Symbol.for("opencode-autotitle.shared")] ??= { claims: new Map(), started: null })
function claim(self, key, windowMs) {
  const now = Date.now()
  const c = shared.claims.get(key)
  if (c && c.owner !== self && !c.owner.closed && now - c.at < windowMs) return false
  if (shared.claims.size > 500) for (const [k, v] of shared.claims) if (v.owner.closed || now - v.at > 3600_000) shared.claims.delete(k)
  shared.claims.set(key, { owner: self, at: now })
  return true
}
const EVENT_CLAIM_MS = 3000

async function setup(ctx) {
  let config, warnings, sources, configFile
  try {
    ;({ config, warnings, sources, configFile } = loadConfig(ctx?.options))
  } catch (err) {
    // loadConfig should not throw; if it does, run on defaults.
    config = { ...DEFAULTS, logFile: defaultLogFile() }
    warnings = [`config load failed (${errText(err)}); using defaults`]
    sources = {}
  }

  const debugEnv = BOOL_TEXT[String(process.env.OPENCODE_AUTOTITLE_DEBUG ?? "").trim().toLowerCase()] === true
  const log = makeLogger({ level: config.logLevel, file: config.logFile, maxBytes: config.logMaxBytes, stderr: debugEnv })
  for (const w of warnings) log.warn(w)

  if (config.disabled) {
    log.info(`opencode-autotitle ${VERSION} disabled by config (${sources.disabled})`)
    return noop
  }

  try {
    return await start(ctx, config, sources, configFile, log)
  } catch (err) {
    log.error(`setup failed: ${errText(err)}`)
    return noop
  }
}

async function start(ctx, config, sources, configFile, log) {
  if (!ctx?.event?.subscribe) {
    log.warn("ctx.event.subscribe unavailable; plugin inactive")
    return noop
  }

  const vocab = makeVocab(config.emoji)
  const E = config.emoji
  const parse = (title) => parseTitle(title, vocab)
  let closed = false
  const self = { closed: false }

  // Per-session record: { topic, emoji } = topic seen at the last stamp and
  // the emoji the plugin itself wrote (null when it never wrote one).
  const memory = new Map()
  const hasStorage = typeof ctx.storage?.get === "function"
  if (!hasStorage) log.debug("ctx.storage unavailable; state kept in memory only")
  const load = async (id) => {
    if (!hasStorage) return memory.get(id)
    try {
      return (await ctx.storage.get(`title/${id}`)) ?? undefined
    } catch (err) {
      log.once("warn", "storage-get", `storage get failed: ${errText(err)}; using memory`)
      return memory.get(id)
    }
  }
  const save = async (id, rec) => {
    memory.set(id, rec)
    if (!hasStorage) return
    try {
      await ctx.storage.set(`title/${id}`, rec)
    } catch (err) {
      log.once("warn", "storage-set", `storage set failed: ${errText(err)}; state in memory only`)
    }
  }

  // One chain per session so events never interleave on the same title.
  const queues = new Map()
  const serial = (id, fn) => {
    const prev = queues.get(id) ?? Promise.resolve()
    const next = prev.then(() => (closed ? undefined : fn())).catch((err) => log.error(`${id}: ${errText(err)}`))
    queues.set(id, next)
    next.finally(() => {
      if (queues.get(id) === next) queues.delete(id)
    })
    return next
  }

  const children = new Set()
  const gh = makeGh({ ghPath: config.ghPath, timeoutMs: config.ghTimeoutMs, log, children })

  const setTitle = async (sessionID, from, next) => {
    if (closed) return
    await ctx.session.update({ sessionID, title: next })
    log.info(`${sessionID} "${clip(from)}" -> "${clip(next)}"`)
  }

  // 📣 with PR numbers and every PR merged -> 🚀.
  async function checkMerged(sessionID) {
    if (closed || !config.prMergeCheck) return
    const session = unwrap(await ctx.session.get({ sessionID }))
    if (!session?.title) return
    const t = parse(session.title)
    if (!vocab.is(t.emoji, "pr") || !t.prs.length || !session.directory) return
    const results = await Promise.all(t.prs.map((n) => gh.prState(session.directory, n)))
    if (closed || !results.every((r) => r.state === "MERGED")) return
    // Re-read inside the queue: the title may have changed during gh calls.
    await serial(sessionID, async () => {
      const fresh = unwrap(await ctx.session.get({ sessionID }))
      const f = parse(fresh?.title)
      if (!vocab.is(f.emoji, "pr") || f.prs.join() !== t.prs.join()) return
      const rec = await load(sessionID)
      if (rec && rec.topic !== f.topic) return log.debug(`${sessionID}: renamed by user, keeping title`)
      await setTitle(sessionID, fresh.title, `${E.merged} ${f.rest}`)
      await save(sessionID, { topic: f.topic, emoji: E.merged })
    })
  }

  async function handle(sessionID, phase) {
    const session = unwrap(await ctx.session.get({ sessionID }))
    if (!session) return
    const kind = classify(session)
    const title = session.title ?? ""
    if (!title.trim() || PLACEHOLDER.test(title)) return // not named yet

    let rec = await load(sessionID)
    const firstTime = !rec
    const cur = parse(title)
    let rest = cur.rest
    let topic = cur.topic

    // Workflow agents are titled with the bare agent name: add a label once.
    if (kind === "workflow" && firstTime && !cur.emoji) {
      const label = await ctx.session.context({ sessionID }).then(labelFrom, () => "")
      if (label) {
        rest = `${cur.rest}: ${label}`
        topic = rest
      }
    }

    if (rec && rec.topic !== topic) return log.debug(`${sessionID}: renamed by user, keeping "${clip(title)}"`)
    if (firstTime && cur.emoji) {
      // Already stamped by someone else: remember the topic, to detect renames.
      rec = { topic, emoji: null }
      await save(sessionID, rec)
    }

    let target = null
    if (kind === "parent") {
      // Renamed once, never again.
      if (firstTime && !cur.emoji && (phase === "started" || phase === "succeeded")) target = E.progress
    } else {
      target = { started: E.progress, succeeded: E.complete, failed: E.blocked }[phase] ?? null
    }

    if (target) {
      const curKey = cur.emoji ? bare(cur.emoji) : null
      const ours = rec?.emoji && curKey === bare(rec.emoji)
      const resumed = vocab.is(cur.emoji, "complete") && bare(target) === bare(E.progress)
      if (curKey === bare(target)) {
        if (!rec) await save(sessionID, { topic, emoji: target })
      } else if (!curKey || ours || resumed) {
        await setTitle(sessionID, title, `${target} ${rest}`)
        await save(sessionID, { topic, emoji: target })
      } else {
        log.debug(`${sessionID}: ${cur.emoji} is not ours, left alone`)
      }
    }

    if (config.prMergeCheck && vocab.is(cur.emoji, "pr")) checkMerged(sessionID).catch((err) => log.error(`merge check: ${errText(err)}`))
  }

  // Periodic sweep: find 📣 sessions and check their PRs.
  let sweeping = false
  async function sweep() {
    if (sweeping || closed) return
    sweeping = true
    try {
      let cursor
      const seen = []
      for (let page = 0; page < 3 && !closed; page++) {
        const res = await ctx.session.list({ limit: 100, ...(cursor ? { cursor } : {}) })
        const body = unwrap(res)
        const items = body?.items ?? body?.data ?? (Array.isArray(body) ? body : [])
        for (const s of items) {
          const t = parse(s?.title)
          if (vocab.is(t.emoji, "pr") && t.prs.length && !s?.time?.archived) seen.push(s.id)
        }
        cursor = res?.cursor?.next ?? body?.cursor?.next
        if (!cursor) break
      }
      log.debug(`sweep: ${seen.length} session(s) with open PRs`)
      for (const id of seen) {
        if (closed) break
        await checkMerged(id).catch((err) => log.error(`merge check: ${errText(err)}`))
      }
    } finally {
      sweeping = false
    }
  }

  const abort = new AbortController()
  let backoffTimer
  let backoffResolve
  void (async () => {
    let backoff = 1000
    while (!abort.signal.aborted) {
      try {
        for await (const event of ctx.event.subscribe({ signal: abort.signal })) {
          if (closed) break
          backoff = 1000
          const phase = PHASES[event?.type]
          if (!phase) continue
          const sessionID = eventProps(event).sessionID
          if (!sessionID) continue
          if (!claim(self, `${sessionID}|${phase}`, EVENT_CLAIM_MS)) continue // another instance has it
          serial(sessionID, () => handle(sessionID, phase))
        }
      } catch (err) {
        if (abort.signal.aborted) break
        log.once("warn", "event-stream", `event stream error: ${errText(err)}; retrying with backoff`)
      }
      if (abort.signal.aborted) break
      await new Promise((resolve) => {
        backoffResolve = resolve
        backoffTimer = setTimeout(resolve, backoff)
      })
      backoff = Math.min(backoff * 2, 60_000)
    }
  })().catch((err) => log.error(`event loop: ${errText(err)}`))

  let timer
  let firstTimer
  const sweepOn = config.prMergeCheck && config.sweepMinutes > 0 && Boolean(ctx.session?.list)
  if (sweepOn) {
    const every = config.sweepMinutes * 60_000
    const run = () => (claim(self, "sweep", every / 2) ? sweep() : Promise.resolve()).catch((err) => log.error(`sweep failed: ${errText(err)}`))
    firstTimer = setTimeout(run, Math.min(5_000, every))
    firstTimer.unref?.()
    timer = setInterval(run, every)
    timer.unref?.()
  }

  const shown = (k) => `${k}=${config[k]}(${sources[k]})`
  // One startup line per process: further instances (one per project location)
  // log theirs at debug. A reload after cleanup logs at info again.
  const first = !shared.started || shared.started.closed || shared.started === self
  if (first) shared.started = self
  log[first ? "info" : "debug"](
    `opencode-autotitle ${VERSION} enabled: ${[
      `emoji=${ROLES.map((r) => E[r]).join("")}`,
      `prMergeCheck=${config.prMergeCheck ? "on" : "off"}(${sources.prMergeCheck})`,
      `sweep=${sweepOn ? `${config.sweepMinutes}m` : "off"}(${sources.sweepMinutes})`,
      shown("ghTimeoutMs"),
      shown("logLevel"),
      `configFile=${configFile ?? "none"}`,
      `node=${process.version}`,
      `pid=${process.pid}`,
    ].join(" ")}`,
  )

  return () => {
    if (closed) return
    closed = true
    self.closed = true
    try {
      abort.abort()
      if (timer) clearInterval(timer)
      if (firstTimer) clearTimeout(firstTimer)
      if (backoffTimer) clearTimeout(backoffTimer)
      backoffResolve?.()
      gh.close()
      log.debug("cleanup: timers cleared, gh children killed")
    } catch (err) {
      log.error(`cleanup: ${errText(err)}`)
    }
  }
}

const plugin = {
  id: "autotitle",
  setup,
  // Internals exposed for tests.
  __test: { loadConfig, makeLogger, makeGh, parseTitle, makeVocab, labelFrom, defaultLogFile, VERSION },
}

export default plugin
