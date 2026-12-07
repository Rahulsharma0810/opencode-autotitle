// Shared test harness: a fake V2 ctx plus an isolated environment (temp HOME,
// temp log file, `gh` stub on PATH). No machine-specific paths.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const ROOT = fileURLToPath(new URL("..", import.meta.url))
export const FIXTURE_BIN = path.join(ROOT, "test", "fixtures", "bin")
export const FIXTURE_EMPTY = path.join(ROOT, "test", "fixtures", "empty")
export const { default: plugin } = await import("../index.js")
export const internals = plugin.__test

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function until(fn, ms = 4000, step = 25) {
  const end = Date.now() + ms
  for (;;) {
    try {
      const v = await fn()
      if (v) return v
    } catch (e) {
      if (Date.now() > end) throw e
    }
    if (Date.now() > end) throw new Error("until: timed out")
    await sleep(step)
  }
}

const ENV_KEYS = Object.keys(process.env).filter((k) => k.startsWith("OPENCODE_AUTOTITLE_") || k === "FAKE_GH_LOG")

// Fresh isolated env: temp dir, HOME and XDG_STATE_HOME inside it, config file
// pointed at a path that does not exist, gh stub first on PATH.
export function isolate({ ghOnPath = true, env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "autotitle-test-"))
  const saved = { ...process.env }
  for (const k of ENV_KEYS) delete process.env[k]
  for (const k of Object.keys(process.env)) if (k.startsWith("OPENCODE_AUTOTITLE_")) delete process.env[k]
  process.env.HOME = dir
  process.env.XDG_STATE_HOME = path.join(dir, "state")
  process.env.OPENCODE_AUTOTITLE_CONFIG = path.join(dir, "no-such-config.json")
  // gh missing: PATH holds only an empty dir (CI images ship a real gh in /usr/bin).
  process.env.PATH = ghOnPath ? `${FIXTURE_BIN}${path.delimiter}/usr/bin${path.delimiter}/bin` : FIXTURE_EMPTY
  process.env.FAKE_GH_LOG = path.join(dir, "gh-calls.log")
  Object.assign(process.env, env)
  return {
    dir,
    logFile: path.join(dir, "state", "opencode-autotitle", "autotitle.log"),
    ghCalls: () => (fs.existsSync(process.env.FAKE_GH_LOG) ? fs.readFileSync(process.env.FAKE_GH_LOG, "utf8").trim().split("\n").filter(Boolean) : []),
    readLog: () => (fs.existsSync(path.join(dir, "state", "opencode-autotitle", "autotitle.log")) ? fs.readFileSync(path.join(dir, "state", "opencode-autotitle", "autotitle.log"), "utf8") : ""),
    restore() {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
      Object.assign(process.env, saved)
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

// Fake V2 ctx. `emit(type, id)` waits for the plugin to process the event.
export async function harness(options = {}, { storage = true, list = true, sessionDir } = {}) {
  const sessions = new Map()
  const messages = new Map()
  const store = new Map()
  const queue = []
  let wake
  const calls = { update: 0, subscribeSignals: [] }
  const ctx = {
    options,
    event: {
      async *subscribe({ signal }) {
        calls.subscribeSignals.push(signal)
        while (!signal.aborted) {
          if (!queue.length) await new Promise((r) => ((wake = r), setTimeout(r, 30)))
          while (queue.length) yield queue.shift()
        }
      },
    },
    session: {
      get: async ({ sessionID }) => ({ ...sessions.get(sessionID) }),
      update: async ({ sessionID, title }) => {
        calls.update++
        sessions.get(sessionID).title = title
      },
      context: async ({ sessionID }) => messages.get(sessionID) ?? [],
    },
  }
  if (list) ctx.session.list = async () => ({ items: [...sessions.values()].map((s) => ({ ...s })), cursor: {} })
  if (storage)
    ctx.storage = {
      get: async (k) => store.get(k),
      set: async (k, v) => void store.set(k, JSON.parse(JSON.stringify(v))),
    }
  const cleanup = await plugin.setup(ctx)
  const dirDefault = sessionDir ?? FIXTURE_EMPTY
  return {
    ctx,
    cleanup,
    calls,
    sessions,
    messages,
    store,
    mk: (id, title, extra = {}) => sessions.set(id, { id, title, directory: dirDefault, ...extra }),
    title: (id) => sessions.get(id).title,
    async emit(type, sessionID, settle = 100) {
      queue.push({ type: `session.execution.${type}`, data: { sessionID } })
      wake?.()
      await sleep(settle)
    },
  }
}
