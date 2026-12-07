import { test, afterEach } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { harness, isolate, sleep, until, FIXTURE_BIN } from "./helpers.mjs"

let iso
afterEach(() => iso?.restore())

const count = (text, re) => (text.match(re) ?? []).length

test("gh missing: logged once, no title change, no crash", async () => {
  iso = isolate({ ghOnPath: false })
  const h = await harness({ sweepMinutes: 0.005 })
  try {
    h.mk("p1", "📣 PR #7: Ship it")
    h.mk("p2", "📣 PR #8: Ship too")
    await sleep(1000) // several sweeps over two sessions
    assert.equal(h.title("p1"), "📣 PR #7: Ship it")
    const log = iso.readLog()
    assert.equal(count(log, /not found/g), 1, log)
    assert.match(log, /WARN .*"gh" not found/)
  } finally {
    h.cleanup()
  }
})

test("session directory missing: logged once per dir, distinct from gh missing", async () => {
  iso = isolate()
  const h = await harness({ sweepMinutes: 0.005 }, { sessionDir: path.join(iso.dir, "gone") })
  try {
    h.mk("p1", "📣 PR #7: Ship it")
    h.mk("p2", "📣 PR #8: Ship too")
    await sleep(1000)
    assert.equal(h.title("p1"), "📣 PR #7: Ship it")
    assert.deepEqual(iso.ghCalls(), []) // gh never spawned
    const log = iso.readLog()
    assert.equal(count(log, /does not exist on this machine/g), 1, log)
    assert.ok(!/not found/.test(log))
  } finally {
    h.cleanup()
  }
})

test("no PR / open PR: quiet (debug only), stays 📣", async () => {
  iso = isolate()
  const h = await harness({ sweepMinutes: 0.005 })
  try {
    h.mk("p1", "📣 PR #98: Nothing here")
    h.mk("p2", "📣 PR #5: Open")
    await sleep(800)
    assert.ok(h.title("p1").startsWith("📣") && h.title("p2").startsWith("📣"))
    assert.ok(iso.ghCalls().length > 0)
    assert.ok(!/WARN|ERROR/.test(iso.readLog()), iso.readLog())
  } finally {
    h.cleanup()
  }
})

test("gh not authenticated: warned once", async () => {
  iso = isolate()
  const h = await harness({ sweepMinutes: 0.005 })
  try {
    h.mk("p1", "📣 PR #96: Needs login")
    await sleep(1000)
    assert.equal(count(iso.readLog(), /not authenticated/g), 1)
  } finally {
    h.cleanup()
  }
})

test("gh hang is killed at ghTimeoutMs and warned once", async () => {
  iso = isolate()
  const h = await harness({ sweepMinutes: 0.005, ghTimeoutMs: 1000 })
  try {
    h.mk("p1", "📣 PR #97: Hangs")
    await until(() => /timed out after 1000ms/.test(iso.readLog()), 5000)
    assert.equal(h.title("p1"), "📣 PR #97: Hangs")
    await sleep(1500)
    assert.equal(count(iso.readLog(), /timed out/g), 1)
  } finally {
    h.cleanup()
  }
})

test("prMergeCheck=false: gh never runs, no sweep", async () => {
  iso = isolate()
  const h = await harness({ sweepMinutes: 0.005, prMergeCheck: false })
  try {
    h.mk("p1", "📣 PR #7: Ship it")
    await h.emit("started", "p1")
    await sleep(700)
    assert.deepEqual(iso.ghCalls(), [])
    assert.equal(h.title("p1"), "📣 PR #7: Ship it")
  } finally {
    h.cleanup()
  }
})

test("ghPath option points at a custom binary", async () => {
  iso = isolate({ ghOnPath: false })
  const h = await harness({ sweepMinutes: 0.005, ghPath: path.join(FIXTURE_BIN, "gh") })
  try {
    h.mk("p1", "📣 PR #7: Ship it")
    await until(() => h.title("p1") === "🚀 PR #7: Ship it")
  } finally {
    h.cleanup()
  }
})

test("cleanup before the first sweep: no sweep, no gh, no title writes after teardown (hot reload)", async () => {
  iso = isolate()
  const h = await harness({ sweepMinutes: 0.005 }) // first sweep at 300 ms
  h.mk("p1", "📣 PR #7: Ship it")
  h.cleanup()
  await sleep(900)
  assert.deepEqual(iso.ghCalls(), [])
  assert.equal(h.title("p1"), "📣 PR #7: Ship it")
  assert.ok(h.calls.subscribeSignals.every((s) => s.aborted))
})

test("cleanup mid-flight kills gh, writes nothing, is idempotent", async () => {
  iso = isolate()
  const h = await harness({ sweepMinutes: 0.005 })
  h.mk("p1", "📣 PR #97: Hangs")
  await until(() => iso.ghCalls().length > 0)
  h.cleanup()
  h.cleanup()
  await sleep(300)
  assert.equal(h.title("p1"), "📣 PR #97: Hangs")
  assert.ok(!/timed out/.test(iso.readLog())) // killed by cleanup, not reported as a timeout
})

test("old instance stays silent after a new one starts (reload)", async () => {
  iso = isolate()
  const a = await harness({ sweepMinutes: 0.005 })
  a.cleanup()
  const b = await harness({ sweepMinutes: 0.005 })
  try {
    a.mk("p1", "📣 PR #7: Ship it")
    b.mk("p1", "📣 PR #7: Ship it")
    await until(() => b.title("p1") === "🚀 PR #7: Ship it")
    assert.equal(a.calls.update, 0)
    assert.equal(a.title("p1"), "📣 PR #7: Ship it")
  } finally {
    b.cleanup()
  }
})

test("hooks never throw: failing session.get / update / list / storage", async () => {
  iso = isolate()
  const h = await harness({ sweepMinutes: 0.005 })
  try {
    h.ctx.session.get = async () => {
      throw new Error("boom get")
    }
    h.ctx.session.list = async () => {
      throw new Error("boom list")
    }
    await h.emit("started", "nope")
    await sleep(500)
    assert.match(iso.readLog(), /ERROR .*boom get/)
    assert.match(iso.readLog(), /ERROR .*sweep failed: boom list/)
    // recovers
    h.ctx.session.get = async ({ sessionID }) => ({ ...h.sessions.get(sessionID) })
    h.ctx.session.update = async () => {
      throw new Error("boom update")
    }
    h.ctx.storage.get = async () => {
      throw new Error("boom storage")
    }
    h.mk("c1", "Audit", { parentID: "p" })
    await h.emit("started", "c1")
    assert.match(iso.readLog(), /boom update/)
    assert.match(iso.readLog(), /storage get failed: boom storage/)
  } finally {
    h.cleanup()
  }
})

test("setup survives missing ctx pieces (no subscribe, no storage, no list)", async () => {
  iso = isolate()
  const { default: plugin } = await import("../index.js")
  const off = await plugin.setup({ session: {} })
  assert.equal(typeof off, "function")
  off()
  assert.match(iso.readLog(), /ctx\.event\.subscribe unavailable/)
  const h = await harness({}, { storage: false, list: false })
  try {
    h.mk("c1", "Audit", { parentID: "p" })
    await h.emit("started", "c1")
    assert.equal(h.title("c1"), "🚧 Audit")
  } finally {
    h.cleanup()
  }
  assert.equal(typeof (await plugin.setup(undefined)), "function")
})

test("package.json version matches the plugin VERSION constant", async () => {
  const { default: plugin } = await import("../index.js")
  const fs = await import("node:fs")
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  assert.equal(plugin.__test.VERSION, pkg.version)
  assert.equal(plugin.id, "autotitle")
})
