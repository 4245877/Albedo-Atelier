import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import { JobError, ValidationError } from "../core/errors";
import { FarmStore } from "./farmStore";

/*
 * Remote start of the next ready queue job. A Moonraker printer is configured
 * via PRINTERS_CONFIG_JSON and its HTTP endpoints are mocked, so the whole path
 * (resolve printer → guard state → POST /printer/print/start → drop the job) is
 * exercised without a real device. Unsupported/invalid cases fail honestly.
 */

let dir: string;
let file: string;
let realFetch: typeof globalThis.fetch;
let startCalls: string[];
let printState: string;
/** The file Klipper reports in `print_stats.filename` — set by a start, like the real firmware. */
let printFile: string;

const config = JSON.stringify([
  {
    id: "k2",
    name: "Creality K2",
    protocol: "moonraker",
    host: "127.0.0.1",
    port: 4408,
    type: "FDM",
    material: "PLA"
  }
]);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "atelier-start-"));
  file = path.join(dir, "state.json");
  startCalls = [];
  printState = "standby"; // → idle
  printFile = "";

  process.env.PRINTERS_CONFIG_PATH = path.join(dir, "no-such-file.json");
  process.env.PRINTERS_CONFIG_JSON = config;

  realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/printer/print/start")) {
      startCalls.push(url);
      // Like Klipper: once the file is opened the job state is `printing` and
      // `print_stats.filename` names it — what lets a start be CONFIRMED.
      printState = "printing";
      printFile = new URL(url).searchParams.get("filename") ?? "";
      return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
    }
    if (url.includes("/printer/objects/query")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          result: { status: { print_stats: { state: printState, filename: printFile } } }
        })
      } as unknown as Response;
    }
    if (url.includes("/server/files/directory")) {
      // The canonical dispatch pre-flight verifies the file exists on the
      // device before reserving anything — answer with the test fixtures.
      return {
        ok: true,
        status: 200,
        json: async () => ({
          result: {
            dirs: [],
            files: [
              { filename: "chalice.gcode", size: 1000 },
              { filename: "vase.gcode", size: 1000 },
              { filename: "x.gcode", size: 1000 }
            ]
          }
        })
      } as unknown as Response;
    }
    return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
  }) as typeof globalThis.fetch;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  delete process.env.PRINTERS_CONFIG_PATH;
  delete process.env.PRINTERS_CONFIG_JSON;
  fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * Starts the farm and records the operator's «стол свободен» for the K2 — the
 * only evidence of a free plate (a never-confirmed bed is UNKNOWN and refused).
 */
async function startWithClearBed(store: FarmStore): Promise<void> {
  await store.start();
  store.commands.clearBed("k2", "part_removed", { actor: "operator-1" });
}

/**
 * The delivery step for a job whose file is *already* on the printer: an
 * operator places it and confirms the transfer under their own name. A start
 * requires a `VERIFIED` device file, and "the operator typed a path that happens
 * to exist" is not that — this is the explicit, audited way to say it.
 */
async function adoptOnDeviceFile(store: FarmStore, taskId: string, printerId = "k2"): Promise<void> {
  const assignment = store.printQueue.assignTask(taskId, printerId, {
    reason: "файл уже лежит на принтере"
  });
  await store.deviceArtifacts.confirmManualTransfer(assignment.id, "operator-1");
}

test("starts the next ready job on its Moonraker printer and drops it from the queue", async () => {
  const store = new FarmStore(file);
  await startWithClearBed(store);
  const job = store.addQueueJob({ title: "Chalice", printer: "k2", material: "PLA", file: "chalice.gcode" });
  await adoptOnDeviceFile(store, job.id);

  const result = await store.startNext();
  assert.equal(result.printer, "Creality K2");
  assert.equal(result.job.title, "Chalice");
  assert.equal(startCalls.length, 1, "a real print-start request was sent");
  assert.ok(startCalls[0].includes("filename=chalice.gcode"));
  assert.deepEqual(store.reads.getQueue(), [], "the started job left the queue");

  await store.stop();
});

function missingFileError(err: unknown): boolean {
  assert.ok(err instanceof JobError);
  assert.equal(err.message, "К заданию не прикреплён файл");
  assert.deepEqual(err.details?.blockers, [{ code: "NO_FILE", message: err.message }]);
  return true;
}

test("refuses a job with no print file (honest, not a fake start)", async () => {
  const store = new FarmStore(file);
  await startWithClearBed(store);
  store.addQueueJob({ title: "Base", printer: "k2" });

  await assert.rejects(() => store.startNext(), missingFileError);
  assert.equal(startCalls.length, 0);
  assert.equal(store.reads.getQueue().length, 1, "the job stays queued");

  await store.stop();
});

test("refuses a job whose printer is not in the farm config", async () => {
  const store = new FarmStore(file);
  await startWithClearBed(store);
  store.addQueueJob({ title: "Orphan", printer: "ghost-printer", file: "x.gcode" });

  await assert.rejects(() => store.startNext(), /не найден/);
  assert.equal(startCalls.length, 0);

  await store.stop();
});

test("an empty ready queue is an honest error", async () => {
  const store = new FarmStore(file);
  await startWithClearBed(store);

  await assert.rejects(() => store.startNext(), /нет заданий/);

  await store.stop();
});

test("two concurrent start-next requests dispatch the single ready job exactly once", async () => {
  const store = new FarmStore(file);
  await startWithClearBed(store);
  const job = store.addQueueJob({ title: "Chalice", printer: "k2", material: "PLA", file: "chalice.gcode" });
  await adoptOnDeviceFile(store, job.id);

  const results = await Promise.allSettled([store.startNext(), store.startNext()]);
  const fulfilled = results.filter((r) => r.status === "fulfilled");
  const rejected = results.filter(
    (r): r is PromiseRejectedResult => r.status === "rejected"
  );

  assert.equal(fulfilled.length, 1, "exactly one request started the job");
  assert.equal(rejected.length, 1);
  assert.match(String(rejected[0].reason), /нет заданий/);
  assert.equal(startCalls.length, 1, "the device received exactly one start command");
  assert.deepEqual(store.reads.getQueue(), []);

  await store.stop();
});

test("a printer's DECLARED material list never becomes the reason a start is refused", async () => {
  // The config says `material: "PLA"`, and this job wants PETG. That used to be
  // a hard `material_mismatch`: the field was read as the filament physically in
  // the machine, and `materialsClash` reduced a capability list like
  // "PLA / PETG / TPU" to its first token — so a PETG job was refused with
  // «заправлен PLA», a sentence nobody had written about that spool.
  //
  // Nothing here reports a live filament, so the honest answer is "unknown", and
  // unknown is a question for the operator, never a contradiction. The material
  // therefore drops out of the refusal entirely and the next real obstacle — an
  // undelivered file — is what the operator is told about. Fail-closed is
  // unchanged; only the reason moved to one that is true.
  //
  // That the unknown becomes a *confirmable question* rather than nothing at all
  // is asserted where it is observable: `launch/executablePath.test.ts`,
  // «material unknown: no false mismatch, a confirmable question instead».
  const store = new FarmStore(file);
  await startWithClearBed(store);
  store.addQueueJob({ title: "Vase", printer: "k2", material: "PETG", file: "vase.gcode" });

  await assert.rejects(
    () => store.startNext(),
    (err: unknown) => {
      assert.ok(err instanceof JobError);
      const message = (err as JobError).message;
      assert.doesNotMatch(message, /не совпадает/, "an unread spool is not a mismatch");
      // A bare "not a mismatch" would also pass if the refusal had become
      // meaningless, so pin what it IS: the next genuine obstacle, named with an
      // action. The declared "PLA" must not appear anywhere in it.
      assert.doesNotMatch(message, /PLA/, "the config's capability list is not evidence");
      assert.match(
        message,
        /файл не подготовлен на принтере/,
        "the operator is told the real obstacle instead"
      );
      return true;
    }
  );
  assert.equal(startCalls.length, 0, "and nothing was started");
  assert.equal(store.reads.getQueue().length, 1, "the job stays queued for the operator");

  await store.stop();
});

test("adding a queue job with an unsafe or non-G-code file is refused", async () => {
  const store = new FarmStore(file);
  await startWithClearBed(store);

  for (const bad of ["../../etc/shadow.gcode", "/abs/path.gcode", "part.stl"]) {
    assert.throws(
      () => store.addQueueJob({ title: "Evil", printer: "k2", file: bad }),
      ValidationError,
      bad
    );
  }
  assert.deepEqual(store.reads.getQueue(), [], "nothing was queued");

  await store.stop();
});

test("a wedged first job can be removed so the rest of the queue runs", async () => {
  // A first `ready` job that can never start (no file) fails every start-next
  // and stays first — the operator must be able to drop it and move on.
  const store = new FarmStore(file);
  await startWithClearBed(store);
  const wedged = store.addQueueJob({ title: "Base", printer: "k2" }); // no file → wedges
  const next = store.addQueueJob({ title: "Chalice", printer: "k2", material: "PLA", file: "chalice.gcode" });
  await adoptOnDeviceFile(store, next.id);

  await assert.rejects(() => store.startNext(), missingFileError);

  const removed = store.removeQueueJob(wedged.id);
  assert.equal(removed.title, "Base");
  assert.equal(store.reads.getQueue().length, 1, "only the runnable job remains");

  const result = await store.startNext();
  assert.equal(result.job.title, "Chalice");
  assert.equal(startCalls.length, 1);

  await store.stop();
});

test("a wedged first job can be parked in review instead of deleted", async () => {
  const store = new FarmStore(file);
  await startWithClearBed(store);
  const wedged = store.addQueueJob({ title: "Orphan", printer: "ghost-printer", file: "x.gcode" });
  const next = store.addQueueJob({ title: "Chalice", printer: "k2", material: "PLA", file: "chalice.gcode" });
  await adoptOnDeviceFile(store, next.id);

  await assert.rejects(() => store.startNext(), /не найден/);

  const parked = store.reviewQueueJob(wedged.id, "принтер не найден");
  assert.equal(parked.status, "review");
  assert.equal(store.reads.getQueue().length, 2, "the parked job is kept, not dropped");

  const result = await store.startNext();
  assert.equal(result.job.title, "Chalice", "start-next skips the parked job");

  await store.stop();
});

test("removing or reviewing an unknown job id is a NotFoundError", async () => {
  const store = new FarmStore(file);
  await startWithClearBed(store);
  assert.throws(() => store.removeQueueJob("nope"), /not found|очереди/);
  assert.throws(() => store.reviewQueueJob("nope"), /not found|очереди/);
  await store.stop();
});

test("a legacy persisted job with an unsafe path is refused at dispatch, not sent", async () => {
  // A state file written before add-time validation existed: the job carries a
  // traversal path. startPrint re-validates at dispatch, so the driver never
  // sees it.
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      queue: {
        seq: 1,
        jobs: [
          {
            id: "q1",
            title: "Legacy",
            printer: "k2",
            material: "PLA",
            eta: "1ч",
            at: "в очереди",
            status: "ready",
            file: "../../etc/shadow.gcode"
          }
        ]
      }
    })
  );

  const store = new FarmStore(file);
  await startWithClearBed(store);

  await assert.rejects(
    () => store.startNext(),
    (err: unknown) => err instanceof ValidationError
  );
  assert.equal(startCalls.length, 0, "the traversal path never reached the device");
  assert.equal(store.reads.getQueue().length, 1);

  await store.stop();
});

// ── HIGH-17: an accepted command is held across a restart, never re-sent ──────

test("a start Klipper ACCEPTS but never begins stays held — through a restart — and is never sent twice", async () => {
  // This Klipper answers 200 to print/start and then just sits there.
  const stuckFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/printer/print/start")) {
      startCalls.push(url);
      return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
    }
    return stuckFetch(input);
  }) as typeof globalThis.fetch;
  printState = "standby";

  const first = new FarmStore(file);
  await startWithClearBed(first);
  const job = first.addQueueJob({ title: "Chalice", printer: "k2", material: "PLA", file: "chalice.gcode" });
  await adoptOnDeviceFile(first, job.id);
  const { runId } = await first.startNext();
  assert.equal(startCalls.length, 1);

  const run = first.printQueue.getTaskDetail(job.id).printRuns.find((r) => r.id === runId)!;
  assert.equal(run.state, "PENDING", "accepted is not running");
  assert.equal(run.metadata.dispatchPhase, "accepted");
  await first.stop();

  // The orchestrator restarts in that window.
  const second = new FarmStore(file);
  await second.start();
  const after = second.printQueue.getTaskDetail(job.id).printRuns.find((r) => r.id === runId)!;
  assert.equal(after.state, "PENDING", "the accepted start was NOT unwound as 'never sent'");
  assert.equal(second.printQueue.getTaskDetail(job.id).task.state, "DISPATCHING");

  await assert.rejects(() => second.startNext(), JobError);
  assert.equal(startCalls.length, 1, "no second start command reached the printer");
  await second.stop();
});
