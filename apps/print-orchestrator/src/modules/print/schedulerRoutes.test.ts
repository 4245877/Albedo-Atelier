import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import Fastify, { type FastifyError, type FastifyInstance } from "fastify";

/*
 * The `/api/print/scheduler` HTTP surface end-to-end through the real farmStore
 * singleton, with no printers configured (the store is never started) — so it
 * exercises the routing, the CSRF/token guard on mutations, the honest "no
 * compatible printers" path, and pin validation against the farm config. env
 * freezes on first import, so process.env is set before anything reads it.
 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "scheduler-routes-"));
const TOKEN = "scheduler-test-token";
process.env.ORCHESTRATOR_API_TOKEN = TOKEN;
process.env.STATE_FILE_PATH = path.join(TMP, "state.json");
process.env.PRINTERS_CONFIG_PATH = path.join(TMP, "no-printers.json");

let app: FastifyInstance;

const auth = { authorization: `Bearer ${TOKEN}` };

before(async () => {
  const { AppError } = await import("../../core/errors");
  const { registerSecurity } = await import("../../http/security");
  const { registerPrintQueueRoutes } = await import("./routes");
  const { farmStore } = await import("../../app/farmStore");

  app = Fastify();
  registerSecurity(app);
  app.setErrorHandler((error: FastifyError, _request, reply) => {
    if (error instanceof AppError) {
      reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
      return;
    }
    const status = typeof error.statusCode === "number" ? error.statusCode : 500;
    reply.code(status).send({ error: { code: "ERR", message: error.message } });
  });
  await app.register(registerPrintQueueRoutes, {
    prefix: "/api/print",
    services: farmStore,
    commands: farmStore.commands
  });
  await app.ready();
});

after(async () => {
  await app.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

test("a mutation without the token is refused by the shared guard", async () => {
  const res = await app.inject({
    method: "POST",
    url: "/api/print/scheduler/queue",
    payload: { title: "no-token" }
  });
  assert.ok(res.statusCode === 401 || res.statusCode === 403);
});

test("POST /scheduler/queue adds a task; GET /scheduler/queue lists it", async () => {
  const add = await app.inject({
    method: "POST",
    url: "/api/print/scheduler/queue",
    headers: auth,
    payload: { title: "Bracket", material: "PETG", priority: 3, unattendedAllowed: true }
  });
  assert.equal(add.statusCode, 200);
  const task = add.json().task.task;
  assert.equal(task.state, "QUEUED");
  assert.equal(task.priority, 3);

  const list = await app.inject({ method: "GET", url: "/api/print/scheduler/queue" });
  assert.equal(list.statusCode, 200);
  assert.ok(list.json().queue.some((row: { task: { id: string } }) => row.task.id === task.id));
  return task;
});

test("params, pin/unpin and reorder round-trip over HTTP", async () => {
  const add = await app.inject({
    method: "POST",
    url: "/api/print/scheduler/queue",
    headers: auth,
    payload: { title: "Params" }
  });
  const detail = add.json().task;
  const taskId = detail.task.id;
  const version = detail.queueEntry.version;

  const params = await app.inject({
    method: "POST",
    url: `/api/print/scheduler/tasks/${taskId}/params`,
    headers: auth,
    payload: { expectedVersion: detail.task.version, priority: 7, deadline: "2026-07-18T09:00:00.000Z", dayNightPreference: "night" }
  });
  assert.equal(params.statusCode, 200);
  assert.equal(params.json().task.priority, 7);
  assert.equal(params.json().task.dayNightPreference, "night");

  // A pin to a printer the farm does not know is refused (400) — no printers are
  // configured in this harness, so any pin is an unknown-printer pin.
  const pin = await app.inject({
    method: "POST",
    url: `/api/print/scheduler/tasks/${taskId}/pin`,
    headers: auth,
    payload: { printer: "ghost-9000" }
  });
  assert.equal(pin.statusCode, 400);

  // Unpin is always safe (idempotent) and leaves the task unpinned.
  const unpin = await app.inject({
    method: "POST",
    url: `/api/print/scheduler/tasks/${taskId}/unpin`,
    headers: auth
  });
  assert.equal(unpin.json().task.pinnedPrinterId, null);

  const reorder = await app.inject({
    method: "POST",
    url: `/api/print/scheduler/tasks/${taskId}/reorder`,
    headers: auth,
    payload: { position: 5, expectedVersion: version }
  });
  assert.equal(reorder.statusCode, 200);
  // Positions are renormalised to POSITION_STEP multiples on every reorder (so the
  // dashboard's neighbour ± 1 never collapses a gap); the sole entry lands at 10.
  assert.equal(reorder.json().entry.position, 10);

  // A stale expectedVersion now conflicts (409).
  const stale = await app.inject({
    method: "POST",
    url: `/api/print/scheduler/tasks/${taskId}/reorder`,
    headers: auth,
    payload: { position: 9, expectedVersion: version }
  });
  assert.equal(stale.statusCode, 409);
});

test("GET /scheduler/compatibility and the plan lifecycle respond over HTTP", async () => {
  const matrix = await app.inject({ method: "GET", url: "/api/print/scheduler/compatibility" });
  assert.equal(matrix.statusCode, 200);
  assert.ok(Array.isArray(matrix.json().printers));

  const draft = await app.inject({ method: "POST", url: "/api/print/scheduler/plans", headers: auth });
  assert.equal(draft.statusCode, 200);
  const planId = draft.json().plan.plan.id;
  assert.equal(draft.json().plan.plan.state, "DRAFT");
  assert.equal(draft.json().plan.plan.revision, 1);

  const url = `/api/print/scheduler/plans/${planId}/confirm`;
  assert.equal(draft.json().plan.canConfirm, false);
  for (const expectedVersion of [undefined, null, "1", 1.5, 0]) {
    const bad = await app.inject({ method: "POST", url, headers: auth, payload: { expectedVersion } });
    assert.equal(bad.statusCode, 400);
  }
  const confirm = await app.inject({ method: "POST", url, headers: auth, payload: { expectedVersion: 1 } });
  assert.equal(confirm.statusCode, 409);
  assert.match(confirm.json().error.message, /нет назначений.*Пересчитайте/);
  const wrongVersion = await app.inject({ method: "POST", url, headers: auth, payload: { expectedVersion: 2 } });
  assert.equal(wrongVersion.statusCode, 409);
  assert.match(wrongVersion.json().error.message, /Версия черновика/);
  const added = await app.inject({
    method: "POST", url: "/api/print/scheduler/queue", headers: auth, payload: { title: "Later" }
  });
  assert.equal(added.statusCode, 200);
  const stale = await app.inject({ method: "POST", url, headers: auth, payload: { expectedVersion: 1 } });
  assert.equal(stale.statusCode, 409);
  assert.match(stale.json().error.message, /очередь.*Пересчитайте/);
  const reread = await app.inject({ method: "GET", url: `/api/print/scheduler/plans/${planId}` });
  assert.equal(reread.json().plan.state, "DRAFT");
  assert.equal(reread.json().staleness.stale, true);
});

test("HTTP pin, assignment and atomic params check adapter support with no live devices", async (t) => {
  const { farmStore } = await import("../../app/farmStore");
  const { openPrintQueueStore } = await import("../../infra/db/store");
  const { PrintQueueService } = await import("../../app/printQueue/printQueueService");
  const db = openPrintQueueStore(":memory:");
  t.after(() => db.close());
  const configs = ["moonraker", "bambu", "anycubic-lan"].map((protocol, i) => ({
    id: ["k2", "a1", "observer"][i], protocol, name: "Test", enabled: true
  } as import("../../infra/printers/config").PrinterConfig));
  const queue = new PrintQueueService(db, { resolvePrinter: (id) => configs.find((p) => p.id === id) });
  t.mock.getter(farmStore, "printQueue", () => queue);
  const post = (url: string, payload: object) =>
    app.inject({ method: "POST", url: "/api/print" + url, headers: auth, payload });
  const observer = { title: "Cable.gcode", pinnedPrinterId: "observer" };
  assert.equal((await post("/scheduler/queue", observer)).statusCode, 409);
  const { task } = queue.addTask({ ...observer, pinnedPrinterId: "k2" });
  const path = `/scheduler/tasks/${task.id}`;
  assert.equal((await post(path + "/pin", { printer: "observer" })).statusCode, 409);
  assert.equal((await post(`/tasks/${task.id}/assign`, { printer: "observer" })).statusCode, 409);
  const edit = (patch: object) => post(path + "/params", patch);
  assert.equal((await edit({ priority: 3, pinnedPrinterId: "a1" })).statusCode, 400);
  assert.equal((await edit({ expectedVersion: 1, priority: 3, pinnedPrinterId: false })).statusCode, 400);
  assert.equal((await edit({ expectedVersion: 1, priority: 3, pinnedPrinterId: "observer" })).statusCode, 409);
  assert.deepEqual(queue.getTask(task.id), task);
  const saved = await edit({ expectedVersion: 1, priority: 3, pinnedPrinterId: "a1" });
  assert.equal(saved.json().task.version, 2);
  assert.equal(saved.json().task.pinnedPrinterId, "a1");
  assert.equal((await edit({ expectedVersion: 1, priority: 5, pinnedPrinterId: null })).statusCode, 409);
  assert.equal(queue.getTask(task.id).priority, 3);
  assert.equal((await edit({ expectedVersion: 2, priority: 4 })).json().task.pinnedPrinterId, "a1");
  assert.equal((await edit({ expectedVersion: 3, pinnedPrinterId: null })).statusCode, 200);
  const reread = await app.inject({ method: "GET", url: "/api/print/scheduler/queue" });
  assert.equal(reread.json().queue[0].task.pinnedPrinterId, null);
  assert.equal(reread.json().queue[0].task.targetPrinter, "a1");
});

test("POST /scheduler/recompute recalculates the recommendations and only that", async () => {
  const res = await app.inject({
    method: "POST",
    url: "/api/print/scheduler/recompute",
    headers: auth,
    payload: { trigger: "print_finished" }
  });
  assert.equal(res.statusCode, 200);
  const plan = res.json().plan;
  // The result of a recompute is always an unconfirmed recommendation, carrying
  // the timeline and the frozen/unplaced sections the operator UI renders.
  assert.equal(plan.plan.state, "DRAFT");
  assert.ok(Array.isArray(plan.timeline));
  assert.ok(Array.isArray(plan.frozen));
  assert.ok(Array.isArray(plan.unplaced));
  assert.ok(plan.staleness && typeof plan.staleness.stale === "boolean");
});

test("POST /scheduler/recompute rejects an unknown trigger by falling back to `manual`", async () => {
  // The trigger is a closed vocabulary so the audit trail groups by a real code;
  // an unrecognised one must not be stored verbatim, and must not 500 either.
  const res = await app.inject({
    method: "POST",
    url: "/api/print/scheduler/recompute",
    headers: auth,
    payload: { trigger: "<script>whatever</script>" }
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().plan.plan.metadata.trigger, "manual");
});

test("recompute needs the token, like every other mutation", async () => {
  const res = await app.inject({ method: "POST", url: "/api/print/scheduler/recompute" });
  assert.equal(res.statusCode, 401);
});

test("GET /scheduler/night reports candidates with the configured buffer", async () => {
  const res = await app.inject({ method: "GET", url: "/api/print/scheduler/night" });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.ok("candidates" in body && "rejected" in body);
  assert.equal(typeof body.safetyBufferRatio, "number");
});

test("material override: unknown printer is refused (400); the active list starts empty", async () => {
  const list = await app.inject({ method: "GET", url: "/api/print/scheduler/material" });
  assert.equal(list.statusCode, 200);
  assert.deepEqual(list.json().overrides, [], "no printers configured → no overrides");

  const bad = await app.inject({
    method: "POST",
    url: "/api/print/scheduler/printers/ghost-9000/material",
    headers: auth,
    payload: { coverageHours: 8 }
  });
  assert.equal(bad.statusCode, 400);
});
