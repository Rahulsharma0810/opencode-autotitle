// The 13 behaviour cases from the original scratch test, against the real
// plugin with a stubbed `gh` on PATH. Sweep runs every 300 ms.
import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { harness, isolate, sleep, until } from "./helpers.mjs"

let iso, h
before(async () => {
  iso = isolate()
  h = await harness({ sweepMinutes: 0.005 })
})
after(() => {
  h.cleanup()
  iso.restore()
})

test("parent: placeholder skipped, then 🚧 exactly once", async () => {
  h.mk("p1", "New session - 2026-11-24T10:00:00.000Z")
  await h.emit("succeeded", "p1")
  assert.equal(h.title("p1"), "New session - 2026-11-24T10:00:00.000Z")
  h.sessions.get("p1").title = "Plan mode bug"
  await h.emit("succeeded", "p1")
  assert.equal(h.title("p1"), "🚧 Plan mode bug")
  await h.emit("succeeded", "p1")
  await h.emit("started", "p1")
  assert.equal(h.title("p1"), "🚧 Plan mode bug") // parent never gets ✅
})

test("parent: user rename after stamp is kept, even with merged PR", async () => {
  h.mk("p2", "Login fix")
  await h.emit("started", "p2")
  assert.equal(h.title("p2"), "🚧 Login fix")
  h.sessions.get("p2").title = "📣 PR #7: My own name" // user renamed, PR merged
  await h.emit("succeeded", "p2")
  await sleep(700) // sweeps
  assert.equal(h.title("p2"), "📣 PR #7: My own name")
})

test("parent: agent changes only emoji/PR prefix (topic same) -> still ours; 📣 -> 🚀 on merge", async () => {
  h.mk("p3", "Login timeout fix")
  await h.emit("started", "p3")
  h.sessions.get("p3").title = "📣 PR #7, #8: Login timeout fix"
  await h.emit("succeeded", "p3") // triggers merge check
  await until(() => h.title("p3") === "🚀 PR #7, #8: Login timeout fix")
})

test("merge: open / closed / mixed / gh failure stay 📣", async () => {
  h.mk("p4", "📣 PR #5: Open one")
  h.mk("p5", "📣 PR #9: Closed one")
  h.mk("p6", "📣 PR #7, #5: Mixed")
  h.mk("p7", "📣 PR #99: No repo")
  await sleep(800)
  for (const id of ["p4", "p5", "p6", "p7"]) assert.ok(h.title(id).startsWith("📣"), `${id}: ${h.title(id)}`)
})

test("merge: agent-stamped 📣 (never seen by plugin) -> 🚀 via sweep", async () => {
  h.mk("p8", "📣 PR #8: Agent made")
  await until(() => h.title("p8") === "🚀 PR #8: Agent made")
})

test("child (parentID): 🚧 -> ✅ -> 🚧 -> ⏸️", async () => {
  h.mk("c1", "Audit routes", { parentID: "p1" })
  await h.emit("started", "c1")
  assert.equal(h.title("c1"), "🚧 Audit routes")
  await h.emit("succeeded", "c1")
  assert.equal(h.title("c1"), "✅ Audit routes")
  await h.emit("started", "c1")
  assert.equal(h.title("c1"), "🚧 Audit routes")
  await h.emit("failed", "c1")
  assert.equal(h.title("c1"), "⏸️ Audit routes")
  await h.emit("interrupted", "c1")
  assert.equal(h.title("c1"), "⏸️ Audit routes")
})

test("operator-child via metadata (parent_id null) is handled", async () => {
  h.mk("c2", "Plugin health check", { metadata: { openchamber: { kind: "operator-child", parentID: "p1" } } })
  await h.emit("started", "c2")
  await h.emit("succeeded", "c2")
  assert.equal(h.title("c2"), "✅ Plugin health check")
})

test("operator-child with metadata as JSON string", async () => {
  h.mk("c3", "Fix thing", { metadata: JSON.stringify({ openchamber: { kind: "operator-child", parentID: "p1" } }) })
  await h.emit("succeeded", "c3")
  assert.equal(h.title("c3"), "✅ Fix thing")
})

test("workflow agent: label from first user message, then ✅", async () => {
  h.mk("w1", "general", { agent: "general", metadata: { openchamber: { kind: "workflow-agent", parentID: "p1" } } })
  h.messages.set("w1", [{ type: "user", text: "Review `src/foo.ts` for bugs.\nBe thorough." }])
  await h.emit("started", "w1")
  assert.equal(h.title("w1"), "🚧 general: Review src/foo.ts for bugs.")
  await h.emit("succeeded", "w1")
  assert.equal(h.title("w1"), "✅ general: Review src/foo.ts for bugs.")
})

test("workflow agent without readable messages keeps bare name + emoji", async () => {
  h.mk("w2", "research", { metadata: { openchamber: { kind: "workflow-agent" } } })
  await h.emit("started", "w2")
  assert.equal(h.title("w2"), "🚧 research")
})

test("child: emoji set by an agent (⏸️, 📣, 🚀) is protected; ✅ is resumable", async () => {
  h.mk("c4", "⏸️ Waiting on user", { parentID: "p1" })
  h.mk("c5", "📣 PR #5: Open", { parentID: "p1" })
  h.mk("c6", "✅ Done by agent", { parentID: "p1" })
  await h.emit("succeeded", "c4")
  await h.emit("started", "c5")
  await h.emit("succeeded", "c5")
  await h.emit("started", "c6")
  assert.equal(h.title("c4"), "⏸️ Waiting on user")
  assert.equal(h.title("c5"), "📣 PR #5: Open")
  assert.equal(h.title("c6"), "🚧 Done by agent")
})

test("child: renamed by user mid-way is kept", async () => {
  h.mk("c7", "Scan repo", { parentID: "p1" })
  await h.emit("started", "c7")
  h.sessions.get("c7").title = "My custom name"
  await h.emit("succeeded", "c7")
  assert.equal(h.title("c7"), "My custom name")
})

test("legacy 🎫 treated as 📣 for merge check", async () => {
  h.mk("p9", "🎫 PR #7: Legacy")
  await until(() => h.title("p9") === "🚀 PR #7: Legacy")
})
