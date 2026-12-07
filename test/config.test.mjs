import { test, afterEach } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { harness, internals, isolate, sleep, until } from "./helpers.mjs"

const { loadConfig, makeLogger } = internals
let iso
afterEach(() => iso?.restore())

const writeCfg = (obj) => {
  const file = path.join(iso.dir, "cfg.json")
  fs.writeFileSync(file, typeof obj === "string" ? obj : JSON.stringify(obj))
  process.env.OPENCODE_AUTOTITLE_CONFIG = file
}

test("defaults with no config file and no env", () => {
  iso = isolate()
  const { config, warnings } = loadConfig(undefined)
  assert.deepEqual(warnings, [])
  assert.equal(config.disabled, false)
  assert.equal(config.sweepMinutes, 5)
  assert.equal(config.prMergeCheck, true)
  assert.equal(config.ghPath, "gh")
  assert.equal(config.ghTimeoutMs, 20_000)
  assert.equal(config.logLevel, "info")
  assert.equal(config.logFile, iso.logFile)
  assert.deepEqual(config.emoji, { progress: "🚧", complete: "✅", pr: "📣", merged: "🚀", blocked: "⏸️", archived: "📦" })
})

test("precedence: options > config file > env > defaults", () => {
  iso = isolate({ env: { OPENCODE_AUTOTITLE_SWEEP_MINUTES: "9", OPENCODE_AUTOTITLE_GH_TIMEOUT_MS: "9000", OPENCODE_AUTOTITLE_LOG_LEVEL: "error" } })
  writeCfg({ sweepMinutes: 7, ghTimeoutMs: 7000 })
  const r = loadConfig({ sweepMinutes: 3 })
  assert.equal(r.config.sweepMinutes, 3) // options
  assert.equal(r.sources.sweepMinutes, "options")
  assert.equal(r.config.ghTimeoutMs, 7000) // file beats env
  assert.equal(r.sources.ghTimeoutMs, "config file")
  assert.equal(r.config.logLevel, "error") // env beats default
  assert.equal(r.sources.logLevel, "env")
  assert.equal(r.config.prMergeCheck, true) // default
  assert.equal(r.sources.prMergeCheck, "default")
})

test("legacy env vars still work (DISABLED, DEBUG, SWEEP_MINUTES, GH)", () => {
  iso = isolate({ env: { OPENCODE_AUTOTITLE_DISABLED: "1", OPENCODE_AUTOTITLE_DEBUG: "true", OPENCODE_AUTOTITLE_SWEEP_MINUTES: "0", OPENCODE_AUTOTITLE_GH: "/opt/gh" } })
  const { config } = loadConfig(undefined)
  assert.equal(config.disabled, true)
  assert.equal(config.logLevel, "debug")
  assert.equal(config.sweepMinutes, 0)
  assert.equal(config.ghPath, "/opt/gh")
})

test("invalid values warn once each and fall back to the next source, never throw", () => {
  iso = isolate({ env: { OPENCODE_AUTOTITLE_SWEEP_MINUTES: "12" } })
  writeCfg({ ghTimeoutMs: "soon" })
  const r = loadConfig({ sweepMinutes: -4, ghTimeoutMs: 5, logLevel: "loud", prMergeCheck: "maybe", bogus: 1 })
  assert.equal(r.config.sweepMinutes, 12) // options invalid -> env
  assert.equal(r.config.ghTimeoutMs, 20_000) // options + file invalid -> default
  assert.equal(r.config.logLevel, "info")
  assert.equal(r.config.prMergeCheck, true)
  const text = r.warnings.join("\n")
  for (const key of ["sweepMinutes", "ghTimeoutMs", "logLevel", "prMergeCheck", "bogus"]) assert.match(text, new RegExp(key))
  assert.equal(r.warnings.filter((w) => /invalid ghTimeoutMs/.test(w)).length, 2) // options + file
})

test("non-object options and a malformed config file are ignored with a warning", () => {
  iso = isolate()
  writeCfg("{ not json")
  const r = loadConfig("nope")
  assert.equal(r.config.sweepMinutes, 5)
  assert.match(r.warnings.join("\n"), /plugin options: expected an object/)
  assert.match(r.warnings.join("\n"), /invalid JSON/)
})

test("custom emoji set: written to titles, defaults still recognised when reading", async () => {
  iso = isolate()
  const h = await harness({ emoji: { progress: "🔧", complete: "🟢", blocked: "🔴", merged: "🎉", bogus: "x", pr: "not an emoji" } })
  try {
    h.mk("c1", "Audit", { parentID: "p" })
    await h.emit("started", "c1")
    assert.equal(h.title("c1"), "🔧 Audit")
    await h.emit("succeeded", "c1")
    assert.equal(h.title("c1"), "🟢 Audit")
    await h.emit("failed", "c1")
    assert.equal(h.title("c1"), "🔴 Audit")
    // default-emoji titles written by agents are still recognised (and protected)
    h.mk("c2", "⏸️ Waiting", { parentID: "p" })
    await h.emit("started", "c2")
    assert.equal(h.title("c2"), "⏸️ Waiting")
    // merge -> configured merged emoji; pr emoji was invalid so default 📣 is used
    h.mk("p1", "📣 PR #7: Ship it")
    await h.emit("started", "p1")
    await until(() => h.title("p1") === "🎉 PR #7: Ship it")
    const log = iso.readLog()
    assert.match(log, /unknown role "bogus"/)
    assert.match(log, /pr: expected a single emoji/)
  } finally {
    h.cleanup()
  }
})

test("disabled: no subscription, one log line", async () => {
  iso = isolate()
  const h = await harness({ disabled: true })
  assert.equal(h.calls.subscribeSignals.length, 0)
  assert.equal(typeof h.cleanup, "function")
  h.cleanup()
  assert.match(iso.readLog(), /disabled by config \(options\)/)
})

test("default-on logging: one redacted startup line, title changes at info, nothing verbose", async () => {
  iso = isolate({ env: { OPENCODE_AUTOTITLE_GH: path.join(os.homedir(), "bin", "gh-secretish") } })
  const h = await harness({ prMergeCheck: false })
  try {
    h.mk("c1", "Audit", { parentID: "p" })
    await h.emit("started", "c1")
    const log = iso.readLog()
    const startup = log.split("\n").filter((l) => /enabled:/.test(l))
    assert.equal(startup.length, 1)
    assert.match(startup[0], /opencode-autotitle \d+\.\d+\.\d+ enabled:.*prMergeCheck=off.*pid=\d+/)
    assert.ok(!startup[0].includes(iso.dir), "temp home must be redacted")
    assert.match(log, /INFO\s+c1 "Audit" -> "🚧 Audit"/)
    assert.ok(!/DEBUG/.test(log))
  } finally {
    h.cleanup()
  }
})

test("logLevel debug is verbose; off writes no file", async () => {
  iso = isolate()
  let h = await harness({ logLevel: "debug", prMergeCheck: false })
  h.mk("c1", "Audit", { parentID: "p" })
  await h.emit("started", "c1")
  h.sessions.get("c1").title = "renamed"
  await h.emit("succeeded", "c1")
  h.cleanup()
  assert.match(iso.readLog(), /DEBUG .*renamed by user/)
  fs.rmSync(path.dirname(iso.logFile), { recursive: true, force: true })
  h = await harness({ logLevel: "off" })
  h.cleanup()
  assert.equal(fs.existsSync(iso.logFile), false)
})

test("log file is size-bounded (rotates to .1) and secrets are redacted", () => {
  iso = isolate()
  const file = path.join(iso.dir, "bounded.log")
  const log = makeLogger({ level: "info", file, maxBytes: 2048 })
  for (let i = 0; i < 200; i++) log.info(`line ${i} ${"x".repeat(40)}`)
  log.info("auth failed with token ghp_ABCDEFGHIJKLMNOP1234 and GH_TOKEN=abc123456789 under " + os.homedir() + "/x")
  const size = fs.statSync(file).size
  assert.ok(size <= 2048, `size ${size}`)
  assert.ok(fs.existsSync(`${file}.1`))
  const all = fs.readFileSync(file, "utf8") + fs.readFileSync(`${file}.1`, "utf8")
  assert.ok(!all.includes("ghp_ABCDEFGHIJKLMNOP1234"))
  assert.ok(!all.includes("abc123456789"))
  assert.ok(!all.includes(os.homedir() + "/x"))
  assert.match(all, /<redacted>/)
})

test("unwritable log file never throws and does not stop the plugin", async () => {
  iso = isolate()
  const blocker = path.join(iso.dir, "blocker")
  fs.writeFileSync(blocker, "a file, not a directory")
  const h = await harness({ logFile: path.join(blocker, "sub", "x.log") })
  try {
    h.mk("c1", "Audit", { parentID: "p" })
    await h.emit("started", "c1")
    assert.equal(h.title("c1"), "🚧 Audit")
  } finally {
    h.cleanup()
  }
})

test("config file supplies options when entry options are empty", async () => {
  iso = isolate()
  writeCfg({ logLevel: "debug", prMergeCheck: false })
  const h = await harness({})
  try {
    h.mk("p1", "📣 PR #7: Ship it")
    await h.emit("started", "p1")
    await sleep(300)
    assert.equal(h.title("p1"), "📣 PR #7: Ship it") // check off
    assert.deepEqual(iso.ghCalls(), [])
    assert.match(iso.readLog(), /prMergeCheck=off\(config file\)/)
  } finally {
    h.cleanup()
  }
})
