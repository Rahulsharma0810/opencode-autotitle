import { test, afterEach } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { harness, isolate, sleep, until, plugin } from "./helpers.mjs"

let iso
afterEach(() => iso?.restore())

// OpenCode loads a plugin once per project location; all instances see every event.
test("several live instances: one event -> one title write, one startup line at info", async () => {
  iso = isolate()
  const a = await harness({ sweepMinutes: 0 })
  const b = await harness({ sweepMinutes: 0 })
  const c = await harness({ sweepMinutes: 0 })
  try {
    for (const h of [a, b, c]) h.mk("c1", "Audit", { parentID: "p" })
    // The same event is delivered to every instance, as the server's stream does.
    await Promise.all([a, b, c].map((h) => h.emit("started", "c1", 150)))
    assert.equal(a.calls.update + b.calls.update + c.calls.update, 1)
    const startup = iso.readLog().split("\n").filter((l) => /enabled:/.test(l))
    assert.equal(startup.length, 1)
  } finally {
    a.cleanup()
    b.cleanup()
    c.cleanup()
  }
})

test("instance handles events again once the claiming instance is cleaned up", async () => {
  iso = isolate()
  const a = await harness({ sweepMinutes: 0 })
  const b = await harness({ sweepMinutes: 0 })
  try {
    a.mk("c1", "Audit", { parentID: "p" })
    b.mk("c1", "Audit", { parentID: "p" })
    await a.emit("started", "c1")
    a.cleanup()
    await b.emit("succeeded", "c1")
    assert.equal(b.title("c1"), "✅ Audit")
  } finally {
    a.cleanup()
    b.cleanup()
  }
})

test("sweep runs once across instances", async () => {
  iso = isolate()
  const a = await harness({ sweepMinutes: 1 }) // first sweep after 5 s, so use claim directly below
  a.cleanup()
  // Two instances with a short interval: only one gh call per PR per sweep window.
  const x = await harness({ sweepMinutes: 0.01 }) // 600 ms
  const y = await harness({ sweepMinutes: 0.01 })
  try {
    for (const h of [x, y]) h.mk("p1", "📣 PR #5: Open one")
    await sleep(900)
    const calls = iso.ghCalls().filter((l) => /\b5\b/.test(l))
    assert.equal(calls.length, 1, `gh calls for PR 5: ${calls.length}`)
  } finally {
    x.cleanup()
    y.cleanup()
  }
})

test("unwritable state dir falls back to the temp dir quietly", async () => {
  iso = isolate()
  const blocker = path.join(iso.dir, "blocker")
  fs.writeFileSync(blocker, "x")
  const tmpDir = fs.mkdtempSync(path.join(iso.dir, "tmp-"))
  const savedTmp = process.env.TMPDIR
  process.env.TMPDIR = tmpDir
  const stderr = []
  const orig = process.stderr.write.bind(process.stderr)
  process.stderr.write = (s) => (stderr.push(String(s)), true)
  let h
  try {
    h = await harness({ logFile: path.join(blocker, "sub", "x.log") })
    h.mk("c1", "Audit", { parentID: "p" })
    await h.emit("started", "c1")
    assert.equal(h.title("c1"), "🚧 Audit")
    const fallback = path.join(os.tmpdir(), "opencode-autotitle", "autotitle.log")
    assert.ok(fs.existsSync(fallback), `fallback log at ${fallback}`)
    assert.match(fs.readFileSync(fallback, "utf8"), /enabled:/)
    assert.equal(stderr.length, 0, `stderr: ${stderr.join("")}`)
  } finally {
    process.stderr.write = orig
    h?.cleanup()
    if (savedTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = savedTmp
  }
})

test("works with no HOME and an empty environment", async () => {
  iso = isolate()
  for (const k of ["HOME", "XDG_STATE_HOME", "OPENCODE_AUTOTITLE_CONFIG", "USERPROFILE"]) delete process.env[k]
  const h = await harness({ logFile: iso.logFile }) // keep the test log out of the real home
  try {
    h.mk("c1", "Audit", { parentID: "p" })
    await h.emit("started", "c1")
    assert.equal(h.title("c1"), "🚧 Audit")
  } finally {
    h.cleanup()
  }
})
