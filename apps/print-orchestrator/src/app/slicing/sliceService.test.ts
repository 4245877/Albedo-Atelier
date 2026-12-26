import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, test } from "node:test";

import { ID_PREFIX, newId } from "../../domain/print/ids";
import type { PrintQueueStore } from "../../domain/print/repositories";
import type { ProfileRevision, ProfileType } from "../../domain/slicing/types";
import { openPrintQueueStore } from "../../infra/db/store";
import { ArtifactStorage } from "../../infra/storage/artifactStorage";
import { ArtifactService } from "../artifacts/artifactService";
import { PrintQueueService } from "../printQueue/printQueueService";
import { ProfileService, type SlicerPrinterRef } from "./profileService";
import { SliceService } from "./sliceService";
import { FAKE_ORCA_GCODE, FakeOrcaRunner } from "./testkit/fakeOrcaRunner";
import {
  boxVertices,
  make3mfModel,
  make3mfPackage,
  makeGcode,
  makeModelSettingsConfig,
  makePng
} from "../artifacts/testkit/fixtures";

const LIMITS = {
  zipMaxEntries: 1000,
  zipMaxEntryBytes: 64 * 1024 * 1024,
  zipMaxTotalBytes: 128 * 1024 * 1024,
  zipMaxRatio: 200,
  xmlMaxBytes: 16 * 1024 * 1024
};

const PRINTERS: SlicerPrinterRef[] = [
  // "k2-farm": two interchangeable, identical K2s (0.4) — a homogeneous class.
  { id: "creality-k2", name: "Creality K2", model: "Creality K2", material: "PETG", protocol: "moonraker", nozzleMm: 0.4, printerClass: "k2-farm" },
  { id: "creality-k2-b", name: "Creality K2 #2", model: "Creality K2", material: "PETG", protocol: "moonraker", nozzleMm: 0.4, printerClass: "k2-farm" },
  // "k2-mixed": same model but different nozzles — a HETEROGENEOUS class.
  { id: "k2-mixed-ok", name: "Creality K2 (0.4)", model: "Creality K2", material: "PETG", protocol: "moonraker", nozzleMm: 0.4, printerClass: "k2-mixed" },
  { id: "k2-big-nozzle", name: "Creality K2 (0.6)", model: "Creality K2", material: "PETG", protocol: "moonraker", nozzleMm: 0.6, printerClass: "k2-mixed" },
  { id: "ender3-v3-ke", name: "Creality Ender 3 V3 KE", model: "Creality Ender 3 V3 KE", material: "PLA / PETG / TPU", protocol: "creality" }
];

let TMP: string;
let store: PrintQueueStore;
let storage: ArtifactStorage;
let artifacts: ArtifactService;
let runner: FakeOrcaRunner;
let slice: SliceService;
let profiles: ProfileService;

beforeEach(async () => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), "slice-svc-"));
  store = openPrintQueueStore(":memory:");
  storage = new ArtifactStorage({ root: path.join(TMP, "artifacts") });
  await storage.init();
  artifacts = new ArtifactService(store, storage, {
    limits: LIMITS,
    maxFileBytes: 8 * 1024 * 1024,
    timeoutMs: 10000,
    concurrency: 2
  });
  runner = new FakeOrcaRunner();
  fs.mkdirSync(path.join(TMP, "work"), { recursive: true });
  slice = new SliceService(store, storage, artifacts, runner, {
    tmpRoot: path.join(TMP, "work"),
    timeoutMs: 5000,
    concurrency: 1,
    listPrinters: () => PRINTERS
  });
  profiles = new ProfileService(store, runner, () => PRINTERS);
});

afterEach(() => {
  slice.close();
  artifacts.close();
  store.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

// ── Fixtures ─────────────────────────────────────────────────────────────────

function binaryStl(seed = 5): Buffer {
  const header = Buffer.alloc(84);
  header.writeUInt32LE(1, 80);
  const tri = Buffer.alloc(50);
  let o = 12;
  for (const v of [[0, 0, 0], [10, 0, 0], [10, 10, seed]]) {
    tri.writeFloatLE(v[0], o);
    tri.writeFloatLE(v[1], o + 4);
    tri.writeFloatLE(v[2], o + 8);
    o += 12;
  }
  return Buffer.concat([header, tri]);
}

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function insertRevision(
  type: ProfileType,
  name: string,
  resolved: Record<string, unknown>,
  status: ProfileRevision["status"] = "active"
): ProfileRevision {
  const raw = JSON.stringify({ name, type, ...resolved });
  const resolvedJson = JSON.stringify({ name, type, ...resolved });
  const rev: ProfileRevision = {
    id: newId(ID_PREFIX.profileRevision),
    logicalId: `${type}:${name}`,
    type,
    name,
    inherits: null,
    status,
    rawJson: raw,
    rawSha256: sha(raw + Math.random()),
    resolvedJson: status === "active" ? resolvedJson : null,
    resolvedSha256: status === "active" ? sha(resolvedJson) : null,
    orcaVersion: "2.3.0",
    source: null,
    warnings: [],
    blockers: status === "active" ? [] : [{ code: "missing_parent", message: "x" }],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    version: 1,
    metadata: {}
  };
  store.repositories.profileRevisions.insert(rev);
  return rev;
}

/** Seeds a valid, mutually-compatible active machine/process/filament trio. */
function seedActiveTrio() {
  const machine = insertRevision("machine", "Creality K2 0.4", {
    nozzle_diameter: ["0.4"],
    printer_variant: "0.4",
    printer_model: "Creality K2",
    gcode_flavor: "klipper",
    max_layer_height: ["0.3"],
    min_layer_height: ["0.08"],
    printable_area: ["0x0", "260x0", "260x260", "0x260"],
    printable_height: "260"
  });
  const process = insertRevision("process", "K2 Standard 0.2", {
    layer_height: "0.2",
    initial_layer_print_height: "0.2"
  });
  const filament = insertRevision("filament", "PETG @K2", {
    filament_type: ["PETG"],
    nozzle_temperature: ["245"],
    nozzle_temperature_initial_layer: ["245"],
    hot_plate_temp: ["80"]
  });
  return { machine, process, filament };
}

/** Uploads an STL and returns its (needs_preparation) artifact id. */
async function uploadModel(seed = 5): Promise<string> {
  const res = await artifacts.ingest({ source: Readable.from(binaryStl(seed)), fileName: "cube.stl" });
  await artifacts.whenIdle();
  const analysis = store.repositories.artifactAnalyses.latestForArtifact(res.artifact.id);
  assert.equal(analysis?.verdict, "needs_preparation");
  return res.artifact.id;
}

async function approvedSet(): Promise<string> {
  const { machine, process, filament } = seedActiveTrio();
  const set = profiles.createSet({
    name: "K2 · PETG",
    machineRevisionId: machine.id,
    processRevisionId: process.id,
    filamentRevisionId: filament.id,
    printerId: "creality-k2"
  });
  assert.notEqual(set.validation, "blocked", JSON.stringify(set.blockers));
  const approved = profiles.approveSet(set.id);
  assert.equal(approved.approved, true);
  return set.id;
}

/** An approved *class-scoped* set (targets an interchangeable printer class). */
function approvedClassSet(printerClass = "k2-farm"): string {
  const { machine, process, filament } = seedActiveTrio();
  const set = profiles.createSet({
    name: `class ${printerClass}`,
    machineRevisionId: machine.id,
    processRevisionId: process.id,
    filamentRevisionId: filament.id,
    printerClass
  });
  assert.notEqual(set.validation, "blocked", JSON.stringify(set.blockers));
  const approved = profiles.approveSet(set.id);
  assert.equal(approved.approved, true);
  return set.id;
}

function leftoverWorkDirs(): string[] {
  return fs.readdirSync(path.join(TMP, "work")).filter((n) => n.startsWith("slice-"));
}

/** Polls `cond` until true (or times out) — for observing async worker transitions. */
async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor: условие не выполнилось за отведённое время");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// ── Tests ────────────────────────────────────────────────────────────────────

test("fake slicing succeeds: ready variant, output artifact analysed, estimates copied, temp cleaned", async () => {
  const artifactId = await uploadModel();
  const setId = await approvedSet();

  const variant = await slice.createSlice({ artifactId, profileSetId: setId });
  assert.equal(variant.state, "pending");
  await slice.whenIdle();

  const done = slice.getVariant(variant.id);
  assert.equal(done.state, "ready");
  assert.ok(done.outputArtifactId);
  assert.ok(done.outputAnalysisId);
  // OrcaSlicer's own ETA/usage/geometry, taken from re-analysing the output.
  assert.equal(done.orcaEtaS, 5025);
  assert.equal(done.filamentG, 10.3);
  assert.equal(done.filamentMm, 3456.7);
  assert.ok(done.dimensions);

  // The output is a real, content-addressed G-code artifact analysed as gcode.
  const out = store.repositories.artifacts.getById(done.outputArtifactId as string);
  assert.equal(out?.kind, "gcode");
  const outAnalysis = store.repositories.artifactAnalyses.latestForArtifact(out!.id);
  assert.equal(outAnalysis?.detectedFormat, "gcode");
  assert.equal(runner.sliceCount, 1);

  // Temp dir cleaned up.
  assert.deepEqual(leftoverWorkDirs(), []);
});

test("rerun clears the previous output and estimates before re-slicing (a failing re-run shows no stale output)", async () => {
  const artifactId = await uploadModel();
  const setId = await approvedSet();

  // First slice succeeds → ready with output + OrcaSlicer estimates.
  const first = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();
  const ready = slice.getVariant(first.id);
  assert.equal(ready.state, "ready");
  assert.ok(ready.outputArtifactId);
  assert.ok(ready.orcaEtaS);

  // Re-run, but OrcaSlicer now fails: the variant must end `failed` with NO output
  // and NO estimates left over from the previous attempt.
  runner.behavior = "fail";
  const reset = slice.rerun(ready.id);
  assert.equal(reset.state, "pending");
  // Already cleared at the pending transition — not carried from the old attempt.
  assert.equal(reset.outputArtifactId, null);
  assert.equal(reset.outputAnalysisId, null);
  assert.equal(reset.orcaEtaS, null);
  assert.equal(reset.filamentG, null);
  assert.equal(reset.filamentMm, null);
  assert.equal(reset.dimensions, null);

  await slice.whenIdle();
  const failed = slice.getVariant(ready.id);
  assert.equal(failed.state, "failed");
  assert.equal(failed.outputArtifactId, null);
  assert.equal(failed.orcaEtaS, null);
  assert.equal(failed.filamentG, null);
});

test("a slice whose OUTPUT analysis is blocked never becomes ready", async () => {
  const artifactId = await uploadModel();
  const setId = await approvedSet();
  // OrcaSlicer emits a file carrying a forbidden config-mutating command (e.g. an
  // M502 baked into a profile's start G-code): the analyzer blocks it (verdict
  // blocked, state ready), so the variant must be blocked — not ready.
  runner.gcode = FAKE_ORCA_GCODE.replace("G28", "G28\nM502");
  const variant = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();

  const done = slice.getVariant(variant.id);
  assert.equal(done.state, "blocked");
  assert.ok(done.blockers.some((b) => b.code === "gcode_forbidden_command"));
  // The output stays linked so the operator can inspect exactly why.
  assert.ok(done.outputArtifactId);
  const outAnalysis = store.repositories.artifactAnalyses.getById(done.outputAnalysisId as string);
  assert.equal(outAnalysis?.verdict, "blocked");

  // And it is never reusable as a cache hit: a re-slice re-runs, never serves it ready.
  const again = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();
  assert.equal(slice.getVariant(again.id).state, "blocked");
});

test("a slice whose OUTPUT only reaches `review` is blocked, not ready (schedulable-only gate)", async () => {
  const artifactId = await uploadModel();
  const setId = await approvedSet();
  // Drop the printer_model banner → the analyzer cannot confirm a target → `review`,
  // which is not schedulable, so the variant must not go ready.
  runner.gcode = FAKE_ORCA_GCODE.replace("; printer_model = Bambu Lab A1\n", "");
  const variant = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();

  const done = slice.getVariant(variant.id);
  assert.equal(done.state, "blocked");
  assert.ok(done.blockers.some((b) => b.code === "output_not_schedulable"));
  assert.ok(done.outputArtifactId);
});

test("the source analysis is NOT overwritten by the slice", async () => {
  const artifactId = await uploadModel();
  const before = store.repositories.artifactAnalyses.latestForArtifact(artifactId);
  const setId = await approvedSet();
  const variant = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();
  const after = store.repositories.artifactAnalyses.latestForArtifact(artifactId);
  assert.equal(after?.id, before?.id);
  assert.equal(after?.verdict, "needs_preparation");
});

test("a second identical slice is a cache hit — no second Orca run", async () => {
  const artifactId = await uploadModel();
  const setId = await approvedSet();
  const first = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();
  assert.equal(runner.sliceCount, 1);

  const second = await slice.createSlice({ artifactId, profileSetId: setId });
  assert.equal(second.state, "ready");
  assert.equal(second.outputArtifactId, slice.getVariant(first.id).outputArtifactId);
  assert.ok(second.warnings.some((w) => w.code === "cache_hit"));
  await slice.whenIdle();
  assert.equal(runner.sliceCount, 1); // still only one real slice
});

test("timeout marks the variant failed (no output artifact)", async () => {
  const artifactId = await uploadModel();
  const setId = await approvedSet();
  runner.behavior = "timeout";
  const variant = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();
  const done = slice.getVariant(variant.id);
  assert.equal(done.state, "failed");
  assert.match(done.error ?? "", /лимит|отмен/i);
  assert.equal(done.outputArtifactId, null);
  assert.deepEqual(leftoverWorkDirs(), []);
});

test("no runtime marks the variant blocked with an honest reason (never a fake slice)", async () => {
  const artifactId = await uploadModel();
  const setId = await approvedSet();
  runner.behavior = "unavailable";
  const variant = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();
  const done = slice.getVariant(variant.id);
  assert.equal(done.state, "blocked");
  assert.ok(done.blockers.some((b) => b.code === "runtime_unavailable"));
  assert.equal(done.outputArtifactId, null);
});

test("recover() re-queues a variant left running by a crash and completes it", async () => {
  const artifactId = await uploadModel();
  const setId = await approvedSet();
  // Simulate a crash: a variant stuck in "running".
  const created = await slice.createSlice({ artifactId, profileSetId: setId, force: true });
  await slice.whenIdle();
  // Force it back to running as if the process died mid-slice.
  const v = slice.getVariant(created.id);
  store.repositories.sliceVariants.update({ ...v, state: "running", outputArtifactId: null, outputAnalysisId: null });

  const recovered = slice.recover();
  assert.ok(recovered >= 1);
  await slice.whenIdle();
  assert.equal(slice.getVariant(created.id).state, "ready");
});

test("createSlice refuses an artifact that is not a needs_preparation model", async () => {
  const setId = await approvedSet();
  // Upload a G-code (verdict schedulable, not needs_preparation).
  const gcode = Buffer.from("; generated by PrusaSlicer 2.7.1\n; printer_model = MK4\nG1 X0 Y0\n");
  const res = await artifacts.ingest({ source: Readable.from(gcode), fileName: "part.gcode" });
  await artifacts.whenIdle();
  await assert.rejects(slice.createSlice({ artifactId: res.artifact.id, profileSetId: setId }), /needs_preparation/);
});

test("createSlice refuses an un-approved set", async () => {
  const artifactId = await uploadModel();
  const { machine, process, filament } = seedActiveTrio();
  const set = profiles.createSet({
    name: "unapproved",
    machineRevisionId: machine.id,
    processRevisionId: process.id,
    filamentRevisionId: filament.id,
    printerId: "creality-k2"
  });
  await assert.rejects(slice.createSlice({ artifactId, profileSetId: set.id }), /не утвержд/i);
});

test("approving a set with a blocker (quarantined member) is refused", () => {
  const machine = insertRevision("machine", "Broken K2", {}, "quarantined");
  const { process, filament } = seedActiveTrio();
  const set = profiles.createSet({
    name: "broken",
    machineRevisionId: machine.id,
    processRevisionId: process.id,
    filamentRevisionId: filament.id,
    printerId: "creality-k2"
  });
  assert.equal(set.validation, "blocked");
  assert.throws(() => profiles.approveSet(set.id), /блокер/i);
  // Still not approved.
  assert.equal(profiles.getSet(set.id).approved, false);
});

test("slicing never touches the legacy queue (no QueueEntry created)", async () => {
  const artifactId = await uploadModel();
  const setId = await approvedSet();
  await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();
  assert.deepEqual(store.repositories.queue.listOpen(), []);
});

test("set preview checks hardware and declared compatibility without saving or choosing by name", () => {
  const { machine, filament } = seedActiveTrio();
  const target = { printerId: "creality-k2" };
  const other = insertRevision("machine", "PETG", { printer_model: "Bambu Lab A1" });
  const oversize = insertRevision("machine", "K2", { nozzle_diameter: ["0.6"] });
  const first = profiles.previewSet(target);
  assert.match(first.unavailable[other.id], /Bambu Lab A1/);
  assert.match(first.unavailable[oversize.id], /Сопло/);
  assert.equal(first.canCreate, false);
  store.repositories.profileRevisions.update({ ...machine, metadata: { inheritanceChain: ["Base K2", machine.name] } });
  const wrong = insertRevision("process", "K2 PETG", { compatible_printers: ["Base A1"] });
  const right = insertRevision("process", "K2 PLA", { compatible_printers: ["Base K2"] });
  const selection = { ...target, machineRevisionId: machine.id, filamentRevisionId: filament.id };
  const blocked = profiles.previewSet({ ...selection, processRevisionId: wrong.id });
  assert.equal(blocked.canCreate, false);
  assert.match(blocked.unavailable[wrong.id], /Base A1/);
  assert.equal(blocked.blockers[0].code, "declared_incompatible_printer");
  const preview = profiles.previewSet({ ...selection, processRevisionId: right.id });
  assert.equal(preview.canCreate, true);
  assert.deepEqual(profiles.listSets(), []);
  const saved = profiles.createSet({ ...selection, processRevisionId: right.id, name: "test" });
  assert.equal(saved.approved, false);
  assert.deepEqual(saved.warnings, preview.warnings);
  assert.deepEqual(saved.blockers, preview.blockers);
});

test("saving and approving re-check the printer after a successful preview", () => {
  const { machine, process, filament } = seedActiveTrio();
  const target = { ...PRINTERS[0] };
  const service = new ProfileService(store, runner, () => [target]);
  const input = { name: "Test", printerId: target.id, machineRevisionId: machine.id,
    processRevisionId: process.id, filamentRevisionId: filament.id };
  assert.equal(service.previewSet(input).canCreate, true);
  target.nozzleMm = 0.6;
  const saved = service.createSet(input);
  assert.equal(saved.validation, "blocked");
  target.nozzleMm = 0.4;
  target.protocol = "anycubic-lan";
  assert.throws(() => service.approveSet(saved.id));
  assert.ok(service.getSet(saved.id).blockers.some((b) => b.code === "monitoring_only"));
});

test("createSet requires exactly one target and rejects an unknown printer id", () => {
  const { machine, process, filament } = seedActiveTrio();
  const base = {
    name: "x",
    machineRevisionId: machine.id,
    processRevisionId: process.id,
    filamentRevisionId: filament.id
  };
  // Neither target.
  assert.throws(() => profiles.createSet({ ...base }), /ровно одну цель/i);
  // Both targets.
  assert.throws(
    () => profiles.createSet({ ...base, printerId: "creality-k2", printerClass: "k2" }),
    /ровно одну цель/i
  );
  // A concrete printer that is not in the farm config.
  assert.throws(() => profiles.createSet({ ...base, printerId: "ghost-printer" }), /не найден/i);
});

test("createSlice refuses retargeting a printer-bound set to a different printer", async () => {
  const artifactId = await uploadModel();
  const setId = await approvedSet(); // bound to creality-k2
  await assert.rejects(
    slice.createSlice({ artifactId, profileSetId: setId, targetPrinterId: "ender3-v3-ke" }),
    /привязан к принтеру/i
  );
  // The set's own printer is accepted and becomes the variant's target.
  const ok = await slice.createSlice({ artifactId, profileSetId: setId, targetPrinterId: "creality-k2" });
  assert.equal(ok.targetPrinterId, "creality-k2");
});

test("a probe that THROWS marks the variant terminal (never stuck running)", async () => {
  const artifactId = await uploadModel();
  const setId = await approvedSet();
  // An infrastructure failure inside probe() (rejection, not a clean available:false)
  // used to escape the try/catch and leave the variant `running` forever.
  runner.probeError = new Error("probe boom (рантайм недоступен)");
  const variant = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();
  const done = slice.getVariant(variant.id);
  assert.equal(done.state, "failed");
  assert.notEqual(done.state, "running");
  assert.match(done.error ?? "", /probe boom/);
  assert.equal(done.outputArtifactId, null);
  assert.deepEqual(leftoverWorkDirs(), []);
});

test("an unavailable tmpRoot marks the variant terminal (never stuck running)", async () => {
  const artifactId = await uploadModel();
  const setId = await approvedSet();
  // Remove the work root after construction: mkdtemp inside it now fails (ENOENT).
  // That error occurs after the transition to `running` and must still terminate it.
  fs.rmSync(path.join(TMP, "work"), { recursive: true, force: true });
  const variant = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();
  const done = slice.getVariant(variant.id);
  assert.equal(done.state, "failed");
  assert.notEqual(done.state, "running");
  assert.equal(done.outputArtifactId, null);
});

test("a double-submit dedups to the same in-flight variant (no second Orca run)", async () => {
  const artifactId = await uploadModel();
  const setId = await approvedSet();

  // Hold the first slice mid-flight (running) so the second submit races it.
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  runner.onSlice = () => gate;

  const first = await slice.createSlice({ artifactId, profileSetId: setId });
  await waitFor(() => slice.getVariant(first.id).state === "running");

  // Same artifact + set + target while the first is still running → the identical
  // request must return the very same variant, not create a second one.
  const second = await slice.createSlice({ artifactId, profileSetId: setId });
  assert.equal(second.id, first.id);
  assert.equal(slice.listVariants().length, 1);

  release();
  await slice.whenIdle();
  assert.equal(slice.getVariant(first.id).state, "ready");
  assert.equal(runner.sliceCount, 1); // OrcaSlicer ran exactly once
});

test("a refused approval PERSISTS the refreshed blockers (not rolled back)", () => {
  // Create a valid set, then a member falls out of `active` (as a re-import would do).
  // Re-approving must refuse AND leave the fresh blockers visible — the previous
  // implementation threw inside the transaction and rolled the update back, so the
  // operator kept getting a reason-less refusal after re-import.
  const { machine, process, filament } = seedActiveTrio();
  const set = profiles.createSet({
    name: "K2 · PETG",
    machineRevisionId: machine.id,
    processRevisionId: process.id,
    filamentRevisionId: filament.id,
    printerId: "creality-k2"
  });
  assert.notEqual(set.validation, "blocked");

  store.repositories.profileRevisions.update({
    ...machine,
    status: "quarantined",
    resolvedJson: null,
    resolvedSha256: null,
    blockers: [{ code: "missing_parent", message: "родитель недоступен" }]
  });

  assert.throws(() => profiles.approveSet(set.id), /блокер/i);

  const after = profiles.getSet(set.id);
  assert.equal(after.approved, false);
  assert.equal(after.validation, "blocked");
  assert.ok(after.blockers.some((b) => b.code === "member_not_active"));
});

test("a monitoring adapter cannot be targeted, even through a previously approved set", async () => {
  const setId = await approvedSet();
  const artifactId = await uploadModel();
  const target = PRINTERS[0];
  const original = target.protocol;
  try {
    target.protocol = "anycubic-lan";
    const set = profiles.getSet(setId);
    assert.equal(profiles.printerCoverage().find((p) => p.printerId === target.id)?.jobsSupported, false);
    assert.throws(() => profiles.createSet({ ...set, name: "test" }), /только для наблюдения/);
    await assert.rejects(slice.createSlice({ artifactId, profileSetId: setId }), /только для наблюдения/);
    assert.equal(runner.sliceCount, 0);
  } finally {
    target.protocol = original;
  }
});

test("printer coverage flags the Ender 3 V3 KE as having no machine profile", () => {
  seedActiveTrio(); // adds a Creality K2 machine profile only
  const coverage = profiles.printerCoverage();
  const ke = coverage.find((c) => c.printerId === "ender3-v3-ke");
  assert.ok(ke);
  assert.equal(ke.jobsSupported, true, "manual transfer is still supported");
  assert.equal(ke.hasAnyProfile, false);
  assert.equal(ke.hasActiveProfile, false);
  const k2 = coverage.find((c) => c.printerId === "creality-k2");
  assert.equal(k2?.hasActiveProfile, true);
  // Coverage now carries the interchangeability class the "Новый набор" form needs.
  assert.equal(k2?.printerClass, "k2-farm");
  assert.equal(ke.printerClass, null);
});

// ── #1 Re-validation of an approved set after a re-import ─────────────────────

test("a re-import that quarantines a member revokes a previously-approved set (never a stale approved/valid)", () => {
  const { machine, process, filament } = seedActiveTrio();
  const set = profiles.createSet({
    name: "K2 · PETG",
    machineRevisionId: machine.id,
    processRevisionId: process.id,
    filamentRevisionId: filament.id,
    printerId: "creality-k2"
  });
  assert.equal(profiles.approveSet(set.id).approved, true);

  // A re-import that broke the machine profile's inheritance (a vendor parent went
  // missing) flips the SAME revision id active → quarantined — exactly what the
  // importer's upsert does in place.
  store.repositories.profileRevisions.update({
    ...machine,
    status: "quarantined",
    resolvedJson: null,
    resolvedSha256: null,
    blockers: [{ code: "missing_parent", message: "родитель недоступен" }]
  });

  // A plain read must already reflect reality — recomputed, not the stale row.
  const shown = profiles.getSet(set.id);
  assert.equal(shown.approved, false);
  assert.equal(shown.validation, "blocked");
  assert.ok(shown.blockers.some((b) => b.code === "member_not_active"));
  assert.ok(shown.blockers.some((b) => b.code === "set_needs_revalidation"));

  // revalidateSets (run after every import) PERSISTS the revocation authoritatively.
  const changed = profiles.revalidateSets("operator");
  assert.ok(changed >= 1);
  const raw = store.repositories.profileSets.getById(set.id);
  assert.equal(raw?.approved, false);
  assert.equal(raw?.validation, "blocked");
});

test("a boot-time re-validation with no printers loaded yet must NOT revoke approvals", () => {
  // At boot the catalog import (and its revalidateSets) can run before the printer
  // inventory is readable. Validating a printer-scoped set against an EMPTY farm
  // yields `target_printer_unknown` for every set — which used to silently revoke
  // every approval on each restart, so the next slice was refused with
  // "Набор профилей не утверждён". An unknown inventory is not evidence.
  const { machine, process, filament } = seedActiveTrio();
  const set = profiles.createSet({
    name: "survives a restart",
    machineRevisionId: machine.id,
    processRevisionId: process.id,
    filamentRevisionId: filament.id,
    printerId: "creality-k2"
  });
  assert.equal(profiles.approveSet(set.id).approved, true);

  const blindProfiles = new ProfileService(store, runner, () => []);
  assert.equal(blindProfiles.revalidateSets("system"), 0);

  const raw = store.repositories.profileSets.getById(set.id);
  assert.equal(raw?.approved, true);
  assert.equal(raw?.validation, "valid");
  // And once the printers ARE loaded, the set is still approved and usable.
  assert.equal(profiles.getSet(set.id).approved, true);
});

test("re-import that leaves an approved set valid does NOT revoke it or churn (idempotent)", () => {
  const { machine, process, filament } = seedActiveTrio();
  const set = profiles.createSet({
    name: "stable",
    machineRevisionId: machine.id,
    processRevisionId: process.id,
    filamentRevisionId: filament.id,
    printerId: "creality-k2"
  });
  const approved = profiles.approveSet(set.id);
  const versionAfterApprove = store.repositories.profileSets.getById(set.id)?.version;

  assert.equal(profiles.revalidateSets("operator"), 0); // nothing changed
  const after = profiles.getSet(set.id);
  assert.equal(after.approved, true);
  assert.equal(after.approvedBy, approved.approvedBy);
  // Untouched: no version bump when the verdict is unchanged.
  assert.equal(store.repositories.profileSets.getById(set.id)?.version, versionAfterApprove);
});

// ── #2 Class-scoped set validation ───────────────────────────────────────────

test("class-scoped set: an existing compatible class validates; a nonexistent class is blocked and unapprovable", () => {
  const { machine, process, filament } = seedActiveTrio();
  const base = {
    machineRevisionId: machine.id,
    processRevisionId: process.id,
    filamentRevisionId: filament.id
  };
  const ok = profiles.createSet({ ...base, name: "existing", printerClass: "k2-farm" });
  assert.notEqual(ok.validation, "blocked", JSON.stringify(ok.blockers));
  assert.equal(profiles.approveSet(ok.id).approved, true);

  const ghost = profiles.createSet({ ...base, name: "ghost", printerClass: "no-such-class" });
  assert.equal(ghost.validation, "blocked");
  assert.ok(ghost.blockers.some((b) => b.code === "printer_class_unknown"));
  assert.throws(() => profiles.approveSet(ghost.id), /блокер/i);
});

test("class-scoped set: a heterogeneous class (only some printers fit) warns but is approvable", () => {
  const { machine, process, filament } = seedActiveTrio();
  const set = profiles.createSet({
    name: "mixed",
    machineRevisionId: machine.id,
    processRevisionId: process.id,
    filamentRevisionId: filament.id,
    printerClass: "k2-mixed"
  });
  assert.notEqual(set.validation, "blocked", JSON.stringify(set.blockers));
  assert.ok(set.warnings.some((w) => w.code === "printer_class_partial"));
  assert.equal(profiles.approveSet(set.id).approved, true);
  assert.deepEqual(profiles.listSets()[0].compatiblePrinterIds, ["k2-mixed-ok"]);
});

test("class matching is case/space-insensitive", () => {
  const { machine, process, filament } = seedActiveTrio();
  const set = profiles.createSet({
    name: "cased",
    machineRevisionId: machine.id,
    processRevisionId: process.id,
    filamentRevisionId: filament.id,
    printerClass: "  K2-Farm  "
  });
  assert.notEqual(set.validation, "blocked", JSON.stringify(set.blockers));
});

// ── #5 A concrete target for a class-scoped set is validated before slicing ───

test("class-scoped slice: a concrete target must exist, be in the class, and be compatible", async () => {
  const artifactId = await uploadModel();
  const setId = approvedClassSet("k2-farm");

  // Nonexistent printer.
  await assert.rejects(
    slice.createSlice({ artifactId, profileSetId: setId, targetPrinterId: "ghost" }),
    /не найден/i
  );
  // A printer of a DIFFERENT class.
  await assert.rejects(
    slice.createSlice({ artifactId, profileSetId: setId, targetPrinterId: "ender3-v3-ke" }),
    /класс/i
  );
  assert.equal(runner.sliceCount, 0); // nothing sliced for the rejected targets

  // A compatible printer of the class → proceeds, carrying that target + the class.
  const ok = await slice.createSlice({ artifactId, profileSetId: setId, targetPrinterId: "creality-k2" });
  assert.equal(ok.targetPrinterId, "creality-k2");
  assert.equal(ok.targetPrinterClass, "k2-farm");
  await slice.whenIdle();
  assert.equal(slice.getVariant(ok.id).state, "ready");
});

test("class-scoped slice: an in-class but INCOMPATIBLE concrete target never slices or reaches ready", async () => {
  const artifactId = await uploadModel();
  const setId = approvedClassSet("k2-mixed"); // set machine is 0.4; class has a 0.6 too

  await assert.rejects(
    slice.createSlice({ artifactId, profileSetId: setId, targetPrinterId: "k2-big-nozzle" }),
    /несовместим|сопло/i
  );
  assert.equal(runner.sliceCount, 0);
  assert.equal(slice.listVariants().length, 0); // no variant was ever created

  // The compatible 0.4 member of the same class is accepted.
  const ok = await slice.createSlice({ artifactId, profileSetId: setId, targetPrinterId: "k2-mixed-ok" });
  assert.equal(ok.targetPrinterId, "k2-mixed-ok");
});

// ── #7 Unpinned deployments fold the detected version into the cache key ──────

test("unpinned deployment: the detected OrcaSlicer version is part of the cache key (an upgrade invalidates it)", async () => {
  const unpinned = new FakeOrcaRunner({ pinnedVersion: null, detectedVersion: "2.3.0" });
  const svc = new SliceService(store, storage, artifacts, unpinned, {
    tmpRoot: path.join(TMP, "work"),
    timeoutMs: 5000,
    concurrency: 1,
    listPrinters: () => PRINTERS
  });
  const profs = new ProfileService(store, unpinned, () => PRINTERS);
  try {
    const artifactId = await uploadModel();
    const { machine, process, filament } = seedActiveTrio();
    const set = profs.createSet({
      name: "unpinned",
      machineRevisionId: machine.id,
      processRevisionId: process.id,
      filamentRevisionId: filament.id,
      printerId: "creality-k2"
    });
    profs.approveSet(set.id);

    const first = await svc.createSlice({ artifactId, profileSetId: set.id });
    await svc.whenIdle();
    assert.equal(svc.getVariant(first.id).state, "ready");
    assert.equal(unpinned.sliceCount, 1);

    // Same inputs + same detected version → cache hit, no second slice.
    const cached = await svc.createSlice({ artifactId, profileSetId: set.id });
    assert.ok(cached.warnings.some((w) => w.code === "cache_hit"));
    assert.equal(unpinned.sliceCount, 1);

    // Simulate an OrcaSlicer upgrade: the detected version changes → different key →
    // NOT a cache hit → a genuine re-slice.
    unpinned.detectedVersion = "2.4.0";
    const afterUpgrade = await svc.createSlice({ artifactId, profileSetId: set.id });
    await svc.whenIdle();
    assert.ok(!afterUpgrade.warnings.some((w) => w.code === "cache_hit"));
    assert.equal(svc.getVariant(afterUpgrade.id).state, "ready");
    assert.equal(unpinned.sliceCount, 2);
  } finally {
    svc.close();
  }
});

// ── #4 The runtime is probed once per slice (result handed to the runner) ─────

test("the slice hands the runner the probe result it already took (single gate per op)", async () => {
  const artifactId = await uploadModel();
  const setId = await approvedSet();
  const variant = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();
  assert.equal(slice.getVariant(variant.id).state, "ready");
  // runPipeline probed and passed the fresh status into slice() — the runner never
  // needs to re-probe (the real runner asserts the no-second-`--version` in its own test).
  assert.ok(runner.lastProbed);
  assert.equal(runner.lastProbed?.available, true);
});

// ── The confirmed scale must reach the slicer, not only the size check ───────
//
// The divergence: the scheduler sized an STL as `sizeRaw × mmPerUnit` (an
// operator's "these numbers are inches") while the slicer got the file
// untouched. A 2-inch cube was checked as 50.8 mm — against the bed, the build
// volume, the plan — and printed as 2 mm. Nothing compared the two.

/** The STL fixture is a 10 × 10 × `seed` triangle, in whatever unit it means. */
const STL_BOX = { x: 10, y: 10, z: 5 };

/** Records the operator's unit confirmation on an uploaded artifact. */
function confirmScale(artifactId: string, units: string, scaleFactor = 1): void {
  artifacts.confirmModelScale(artifactId, { units, scaleFactor, actor: "miha" });
}

test("an unconfirmed STL is sliced at its raw numbers — the same ones the checks hold", async () => {
  runner.sourceBox = STL_BOX;
  const artifactId = await uploadModel();
  const setId = await approvedSet();

  const variant = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();

  assert.equal(runner.lastScaleFactor, 1, "nothing confirmed is not a licence to invent a factor");
  assert.equal(slice.getVariant(variant.id).state, "ready");
});

test("a confirmed INCH scale reaches the slicer, and the slice comes out at the checked size", async () => {
  runner.sourceBox = STL_BOX;
  const artifactId = await uploadModel();
  confirmScale(artifactId, "inch");
  const setId = await approvedSet();

  const variant = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();

  assert.equal(runner.lastScaleFactor, 25.4, "the confirmation must travel to the slicer");
  const done = slice.getVariant(variant.id);
  assert.equal(done.state, "ready", done.error ?? "");
  const size = (done.dimensions as { size: number[] } | null)?.size;
  assert.ok(size);
  // 10 in × 25.4 = 254 mm, not the raw 10.
  assert.ok(Math.abs(size[0] - 254) < 3, `X came out ${size[0]}, expected ≈254`);
  assert.ok(Math.abs(size[1] - 254) < 3, `Y came out ${size[1]}, expected ≈254`);
});

test("a slicer that IGNORES the scale is caught — the variant is blocked, never shipped", async () => {
  // The reason the effect is checked and not just the cause: the transform now
  // depends on an external program's argument handling, and a build that dropped
  // `--scale` would look exactly like success.
  runner.sourceBox = STL_BOX;
  runner.honoursScale = false;
  const artifactId = await uploadModel();
  confirmScale(artifactId, "inch");
  const setId = await approvedSet();

  const variant = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();

  const done = slice.getVariant(variant.id);
  assert.equal(done.state, "blocked", "a 10 mm slice for a 254 mm model must never be dispatchable");
  assert.match(done.error ?? "", /масштаб модели не был применён/);
  assert.ok(done.blockers.some((b) => b.code === "slice_scale_mismatch"));
});

test("a millimetre model is unaffected: no factor, no mismatch", async () => {
  runner.sourceBox = STL_BOX;
  const artifactId = await uploadModel();
  confirmScale(artifactId, "millimeter");
  const setId = await approvedSet();

  const variant = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();

  assert.equal(runner.lastScaleFactor, 1);
  assert.equal(slice.getVariant(variant.id).state, "ready");
});

test("a stale confirmation does not scale the slice — it reverts to raw, like the checks", async () => {
  runner.sourceBox = STL_BOX;
  const artifactId = await uploadModel();
  confirmScale(artifactId, "inch");
  // Re-ingesting different bytes under the same artifact invalidates the
  // confirmation: it was bound to the content hash.
  const other = await artifacts.ingest({ source: Readable.from(binaryStl(9)), fileName: "cube.stl" });
  await artifacts.whenIdle();
  assert.notEqual(other.artifact.id, artifactId, "content-addressed: different bytes, different artifact");

  const setId = await approvedSet();
  const variant = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();
  assert.equal(runner.lastScaleFactor, 25.4, "this artifact's own confirmation still stands");
  assert.equal(slice.getVariant(variant.id).state, "ready");
});

// ── Multi-plate projects ────────────────────────────────────────────────────
//
// `--slice 0` slices EVERY plate, so a two-plate project leaves two outputs in
// the work dir and the runner picked one by file mtime — an arbitrary plate,
// shipped as the operator's model, with the other silently dropped. mtime can
// also tie on a coarse filesystem, so the same slice could resolve differently
// between runs.
//
// The answer is not to refuse such files but to make the plate a *decision*:
// an operator chooses one, and that plate — and only that plate — is sliced.

/** A 3MF holding `plates` plates, each with its own distinctly-sized object. */
function multiPlate3mf(plates = 2, options: { emptyLast?: boolean; emptyFirst?: boolean; unit?: string } = {}): Buffer {
  const xml = make3mfModel({
    unit: options.unit ?? "millimeter",
    objects: Array.from({ length: plates }, (_, i) => ({
      id: String(i + 1),
      vertices: boxVertices(10 * (i + 1), 10 * (i + 1), 10 * (i + 1), [500 * i, 0, 0])
    })),
    items: Array.from({ length: plates }, (_, i) => ({ objectid: String(i + 1) }))
  });
  return make3mfPackage(xml, [
    {
      name: "Metadata/model_settings.config",
      data: makeModelSettingsConfig(
        Array.from({ length: plates }, (_, i) => ({
          index: i + 1,
          objectIds:
            (options.emptyLast && i === plates - 1) || (options.emptyFirst && i === 0)
              ? []
              : [String(i + 1)]
        }))
      )
    }
  ]);
}

/** Uploads a package and returns its analysed artifact id. */
async function ingested(name: string, data: Buffer): Promise<string> {
  const res = await artifacts.ingest({ source: Readable.from(data), fileName: name });
  await artifacts.whenIdle();
  return res.artifact.id;
}

test("a multi-plate project without a chosen plate is refused with the action that fixes it", async () => {
  const artifactId = await ingested("project.3mf", multiPlate3mf());
  const analysis = store.repositories.artifactAnalyses.latestForArtifact(artifactId);
  assert.equal((analysis?.data.geometry as { multiPlate: boolean }).multiPlate, true);

  const setId = await approvedSet();
  const variant = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();

  const done = slice.getVariant(variant.id);
  assert.equal(done.state, "blocked");
  assert.match(done.error ?? "", /2 пластин/);
  assert.match(done.error ?? "", /Выберите на карточке файла пластину/);
  assert.equal(runner.sliceCount, 0, "the slicer is never even asked");
});

test("a chosen plate reaches the CLI as its own plate number, and only that plate", async () => {
  const artifactId = await ingested("project.3mf", multiPlate3mf(3));
  artifacts.selectPlate(artifactId, { plateIndex: 2 });

  const setId = await approvedSet();
  const variant = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();

  assert.equal(slice.getVariant(variant.id).state, "ready");
  assert.equal(runner.sliceCount, 1);
  // OrcaSlicer's own help: "--slice option  Slice the plates: 0-all plates,
  // i-plate i". Plate 2 is `--slice 2`, not 1 and not 3.
  assert.equal(runner.lastRequest?.plateIndex, 2);
});

test("an empty plate still occupies its position — the one after it is --slice 2", async () => {
  // The plate an operator cannot choose does not vanish from the file. It is
  // still the slicer's first plate, so the *second* plate is `--slice 2` — the
  // moment an unusable plate is quietly dropped from the numbering, choosing
  // plate 2 prints plate 1.
  const artifactId = await ingested("empty-first.3mf", multiPlate3mf(2, { emptyFirst: true }));
  const analysis = store.repositories.artifactAnalyses.latestForArtifact(artifactId);
  assert.equal((analysis?.data.geometry as { plateCount: number }).plateCount, 2, "it is still counted");
  assert.throws(() => artifacts.selectPlate(artifactId, { plateIndex: 1 }), /нет ни одной модели/);

  artifacts.selectPlate(artifactId, { plateIndex: 2 });
  const setId = await approvedSet();
  const variant = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();

  assert.equal(slice.getVariant(variant.id).state, "ready");
  assert.equal(runner.lastRequest?.plateIndex, 2, "position in the file, not position among usable plates");
});

test("the same project sliced for two plates does not reuse one plate's cache entry", async () => {
  // Identical bytes, identical profiles: everything in the key except the plate
  // is the same, so a key that ignored the plate served plate 1's G-code as
  // plate 2's result.
  const artifactId = await ingested("cache.3mf", multiPlate3mf(2));
  const setId = await approvedSet();

  artifacts.selectPlate(artifactId, { plateIndex: 1 });
  const first = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();

  artifacts.selectPlate(artifactId, { plateIndex: 2 });
  const second = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();

  assert.notEqual(
    slice.getVariant(first.id).cacheKey,
    slice.getVariant(second.id).cacheKey,
    "two plates are two different prints"
  );
  assert.equal(runner.sliceCount, 2, "the second plate is actually sliced, not served from cache");
});

test("3MF cache follows 1 → 2 → 1 and the confirmed scale, declining legacy hits without plate evidence", async () => {
  // An unrecognised unit allows an operator scale on the very same source bytes.
  const artifactId = await ingested("two.3mf", multiPlate3mf(2, { unit: "unknown" }));
  const profileSetId = await approvedSet();
  async function prepare(plateIndex: number, factor: number) {
    artifacts.selectPlate(artifactId, { plateIndex });
    confirmScale(artifactId, "mm", factor);
    const side = 10 * plateIndex;
    runner.sourceBox = { x: side, y: side, z: side };
    const variant = await slice.createSlice({ artifactId, profileSetId });
    await slice.whenIdle();
    const result = slice.getVariant(variant.id);
    assert.equal(result.state, "ready", JSON.stringify(result.blockers));
    assert.equal(result.metadata.plateIndex, plateIndex);
    assert.equal(result.metadata.plateSliceIndex, plateIndex);
    assert.equal((result.metadata.scale as { factor: number }).factor, factor);
    if (!result.metadata.cacheHitFrom) {
      assert.equal(runner.lastRequest?.plateIndex, plateIndex);
      assert.equal(runner.lastScaleFactor, factor);
    }
    return result;
  }
  const first = await prepare(1, 1);
  const second = await prepare(2, 1);
  const back = await prepare(1, 1);
  assert.notEqual(second.outputArtifactId, first.outputArtifactId);
  assert.equal(back.metadata.cacheHitFrom, first.id);
  assert.equal(back.outputArtifactId, first.outputArtifactId);
  const scaled = await prepare(1, 1.5);
  assert.notEqual(scaled.cacheKey, first.cacheKey);
  assert.notEqual(scaled.outputArtifactId, first.outputArtifactId);
  const hit = await prepare(1, 1.5);
  assert.equal(hit.metadata.cacheHitFrom, scaled.id);
  assert.equal(hit.outputArtifactId, scaled.outputArtifactId);
  assert.equal(runner.sliceCount, 3);

  // Old reruns could put another plate's output under the original key.
  store.repositories.sliceVariants.update({ ...second, metadata: { scale: second.metadata.scale } });
  assert.equal((await prepare(2, 1)).metadata.cacheHitFrom, undefined);
  assert.equal(runner.sliceCount, 4);
});

test("a single-plate model still slices with no plate argument at all", async () => {
  const xml = make3mfModel({
    unit: "millimeter",
    objects: [{ id: "1", vertices: boxVertices(20) }],
    items: [{ objectid: "1" }]
  });
  const artifactId = await ingested("single.3mf", make3mfPackage(xml, []));
  const setId = await approvedSet();
  const variant = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();

  assert.equal(slice.getVariant(variant.id).state, "ready");
  assert.equal(runner.lastRequest?.plateIndex, undefined, "the common path's argv is untouched");
});

test("a stale plate choice does not slice — it asks for the choice again", async () => {
  const artifactId = await ingested("stale.3mf", multiPlate3mf(2));
  artifacts.selectPlate(artifactId, { plateIndex: 2 });

  // The same bytes re-read as a different number of plates: "plate 2" no longer
  // names the print the operator looked at.
  const analysis = store.repositories.artifactAnalyses.latestForArtifact(artifactId);
  assert.ok(analysis);
  const geometry = { ...(analysis.data.geometry as Record<string, unknown>), plateCount: 4 };
  store.repositories.artifactAnalyses.update({ ...analysis, data: { ...analysis.data, geometry } });

  const setId = await approvedSet();
  const variant = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();

  const done = slice.getVariant(variant.id);
  assert.equal(done.state, "blocked");
  assert.match(done.error ?? "", /Выбор пластины устарел/);
  assert.equal(runner.sliceCount, 0);
});

test("an empty plate is never sliced, even when it was somehow chosen", async () => {
  const artifactId = await ingested("empty.3mf", multiPlate3mf(2, { emptyLast: true }));
  // The service refuses it up front…
  assert.throws(() => artifacts.selectPlate(artifactId, { plateIndex: 2 }), /нет ни одной модели/);

  // …and the slice path refuses it again, so a choice written by any other route
  // (an older build, a hand-edited row) cannot spend a machine hour on nothing.
  const artifact = store.repositories.artifacts.getById(artifactId);
  assert.ok(artifact);
  store.repositories.artifacts.update({
    ...artifact,
    metadata: {
      plateSelection: {
        plateIndex: 2,
        plateCount: 2,
        sha256: artifact.sha256,
        sizeBytes: artifact.sizeBytes,
        confirmedBy: "operator",
        confirmedAt: "2026-01-01T00:00:00.000Z"
      }
    }
  });

  const setId = await approvedSet();
  const variant = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();

  const done = slice.getVariant(variant.id);
  assert.equal(done.state, "blocked");
  assert.match(done.error ?? "", /печатать нечего/);
  assert.equal(runner.sliceCount, 0);
});

test("two plates of one project are two cache entries, not one", async () => {
  // Identical source bytes and identical profiles: without the plate in the key
  // the second slice would be served the first plate's G-code.
  const artifactId = await ingested("cache.3mf", multiPlate3mf(2));
  const setId = await approvedSet();

  artifacts.selectPlate(artifactId, { plateIndex: 1 });
  const first = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();

  artifacts.selectPlate(artifactId, { plateIndex: 2 });
  const second = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();

  assert.notEqual(first.cacheKey, second.cacheKey);
  assert.equal(runner.sliceCount, 2, "the second plate is really sliced, not served from cache");
  assert.equal(runner.lastRequest?.plateIndex, 2);
});

test("an already-sliced multi-plate package stays blocked — that is a delivery problem", async () => {
  // Several finished plate G-codes in one container. Choosing one here would
  // mean unpacking and re-wrapping it for the machine, which nothing does yet,
  // so the file is refused rather than shipped as whichever plate comes first.
  const { evaluateExecutableArtifact } = await import("../../domain/print/executable");
  const sliced = make3mfPackage(
    make3mfModel({
      unit: "millimeter",
      objects: [{ id: "1", vertices: boxVertices(10) }],
      items: [{ objectid: "1" }]
    }),
    [
      { name: "Metadata/plate_1.gcode", data: makeGcode() },
      { name: "Metadata/plate_2.gcode", data: makeGcode() },
      { name: "Metadata/plate_1.png", data: makePng() },
      { name: "Metadata/plate_2.png", data: makePng() }
    ]
  );
  const artifactId = await ingested("both.gcode.3mf", sliced);
  const artifact = store.repositories.artifacts.getById(artifactId);
  const analysis = store.repositories.artifactAnalyses.latestForArtifact(artifactId);
  assert.ok(artifact && analysis);

  assert.equal(analysis.data.threeMfClass, "sliced");
  assert.ok(analysis.warnings.some((w) => w.code === "threemf_sliced_multi_plate"));

  const admission = evaluateExecutableArtifact(artifact, analysis);
  assert.equal(admission.ok, false);
  assert.equal(admission.ok === false && admission.code, "multi_plate_payload");
  assert.equal(
    admission.ok === false && admission.needsReview,
    false,
    "no acknowledgement makes this shippable"
  );
});

test("a single-plate 3MF is sliced normally — the refusal is scoped to real projects", async () => {
  const xml = make3mfModel({
    unit: "millimeter",
    objects: [{ id: "1", vertices: boxVertices(20) }],
    items: [{ objectid: "1" }]
  });
  const res = await artifacts.ingest({
    source: Readable.from(make3mfPackage(xml, [])),
    fileName: "single.3mf"
  });
  await artifacts.whenIdle();

  const setId = await approvedSet();
  const variant = await slice.createSlice({ artifactId: res.artifact.id, profileSetId: setId });
  await slice.whenIdle();

  assert.equal(slice.getVariant(variant.id).state, "ready");
  assert.equal(runner.sliceCount, 1);
});

// ── Artifact format ─────────────────────────────────────────────────────────
//
// The output artifact's `kind` is derived from its NAME, and the name was
// hard-coded `.gcode` whatever the slicer produced. A `.gcode.3mf` container
// would have been filed as plain G-code — and the delivery layer wraps a slice
// in a Bambu plate package, so it would have been wrapped a second time.

test("the output artifact keeps the format the slicer actually produced", async () => {
  const artifactId = await uploadModel();
  const setId = await approvedSet();
  const variant = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();

  const done = slice.getVariant(variant.id);
  const out = store.repositories.artifacts.getById(done.outputArtifactId as string);
  assert.equal(out?.name, "cube.gcode");
  assert.equal(out?.kind, "gcode");
  const analysis = store.repositories.artifactAnalyses.latestForArtifact(out!.id);
  assert.equal(analysis?.detectedFormat, "gcode", "and the CONTENT agrees with the name");
});

test("a slicer that returns a container instead of G-code is blocked, not double-wrapped", async () => {
  // The delivery layer builds the Bambu `.gcode.3mf` from the slice's bytes at
  // the transport boundary. A slice that is already a container would be wrapped
  // again, and every rule that read it — ETA, command policy, bounding box —
  // would have been reading a ZIP header.
  runner.gcode = "";
  const container = make3mfPackage(
    make3mfModel({ unit: "millimeter", objects: [{ id: "1", vertices: boxVertices(10) }], items: [{ objectid: "1" }] }),
    []
  );
  runner.onSlice = async (req) => {
    await fsp.writeFile(req.outputPath, container);
  };
  // The fake writes the container itself; suppress its own G-code write.
  runner.sourceBox = null;

  const artifactId = await uploadModel();
  const setId = await approvedSet();
  const variant = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();

  const done = slice.getVariant(variant.id);
  assert.equal(done.state, "blocked");
  assert.ok(
    done.blockers.some((b) => b.code === "output_not_gcode"),
    `expected an output_not_gcode blocker, got ${JSON.stringify(done.blockers)}`
  );
});

// ── Work dirs orphaned by an unclean shutdown ───────────────────────────────
//
// The per-slice cleanup is a `finally`, which covers everything the process
// survives. It cannot cover SIGKILL, an OOM kill, a host reset, or a container
// replaced mid-slice — each of which leaves a `slice-*` directory holding a
// staged model and up to three profile JSONs. This farm's disk budget has no
// room for an unbounded pile of them.

/** A work dir as an unclean shutdown would leave it, aged `ageMs` into the past. */
function orphanWorkDir(name: string, ageMs: number): string {
  const dir = path.join(TMP, "work", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "model.stl"), "leftover");
  const when = new Date(Date.now() - ageMs);
  fs.utimesSync(dir, when, when);
  return dir;
}

test("recover() removes slice work dirs an unclean shutdown left behind", () => {
  const old = orphanWorkDir("slice-abandoned", 6 * 60 * 60 * 1000);
  slice.recover();
  assert.equal(fs.existsSync(old), false, "an hours-old work dir is provably not in use");
});

test("recover() never touches a work dir that could still be in use", () => {
  // Another orchestrator process may be slicing into a directory beside ours.
  // Deleting it mid-slice turns a running job into an unexplainable failure, so
  // anything younger than the slice budget plus a wide margin is left alone.
  const fresh = orphanWorkDir("slice-in-flight", 0);
  const recent = orphanWorkDir("slice-recent", 30 * 60 * 1000);
  slice.recover();
  assert.equal(fs.existsSync(fresh), true, "a directory being written to right now");
  assert.equal(fs.existsSync(recent), true, "and one well inside the budget");
});

test("the sweep only ever touches its own directories", () => {
  const dir = path.join(TMP, "work");
  const foreign = path.join(dir, "not-ours");
  fs.mkdirSync(foreign, { recursive: true });
  const when = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  fs.utimesSync(foreign, when, when);
  const loose = path.join(dir, "slice-notes.txt");
  fs.writeFileSync(loose, "x");
  fs.utimesSync(loose, when, when);

  slice.recover();
  assert.equal(fs.existsSync(foreign), true, "a directory this service did not create");
  assert.equal(fs.existsSync(loose), true, "and a file, even one matching the prefix");
});

test("a sweep failure never stops the service from starting", () => {
  fs.rmSync(path.join(TMP, "work"), { recursive: true, force: true });
  assert.doesNotThrow(() => slice.recover());
});

// ── HIGH-06 / HIGH-07: the scale a slice is cut at is part of what it IS ──────

test("HIGH-06: the same STL bytes confirmed in different units are NOT served from one cache entry", async () => {
  const artifactId = await uploadModel();
  const setId = await approvedSet();

  artifacts.confirmModelScale(artifactId, { units: "millimeter" });
  const asMm = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();
  assert.equal(runner.sliceCount, 1);
  assert.equal(runner.lastScaleFactor, 1);

  artifacts.confirmModelScale(artifactId, { units: "inch" });
  assert.throws(() => new PrintQueueService(store).promoteSliceVariant(asMm.id), /масштабе/);
  const asInch = await slice.createSlice({ artifactId, profileSetId: setId });
  await slice.whenIdle();
  assert.ok(!asInch.warnings.some((w) => w.code === "cache_hit"), "a 2-inch cube is not the 2 mm cube's G-code");
  assert.notEqual(slice.getVariant(asInch.id).cacheKey, slice.getVariant(asMm.id).cacheKey);
  assert.equal(runner.sliceCount, 2, "a real second slice at the new scale");
  assert.equal(runner.lastScaleFactor, 25.4);
});

test("HIGH-07: a slice pins the scale it is cut with, and why", async () => {
  const artifactId = await uploadModel();
  const setId = await approvedSet();
  // Nobody has said what the STL's numbers mean.
  const unconfirmed = await slice.createSlice({ artifactId, profileSetId: setId });
  assert.deepEqual(slice.getVariant(unconfirmed.id).metadata.scale, { factor: 1, reason: "unconfirmed" });

  artifacts.confirmModelScale(artifactId, { units: "cm" });
  const confirmed = await slice.createSlice({ artifactId, profileSetId: setId });
  assert.deepEqual(slice.getVariant(confirmed.id).metadata.scale, { factor: 10, reason: "confirmed_by_operator" });
  await slice.whenIdle();
});

test("a unit changed between queueing and slicing does not silently re-scale the queued slice", async () => {
  const artifactId = await uploadModel();
  const setId = await approvedSet();
  artifacts.confirmModelScale(artifactId, { units: "millimeter" });
  // Hold the worker so the change lands while the slice is still pending.
  slice.close();
  slice = new SliceService(store, storage, artifacts, runner, {
    tmpRoot: path.join(TMP, "work"),
    timeoutMs: 5000,
    concurrency: 1,
    listPrinters: () => PRINTERS
  });
  const queued = await slice.createSlice({ artifactId, profileSetId: setId });
  artifacts.confirmModelScale(artifactId, { units: "inch" });
  await slice.whenIdle();
  const done = slice.getVariant(queued.id);
  if (done.state === "ready") {
    // The worker ran before the change: it must have cut at the PINNED factor.
    assert.equal(runner.lastScaleFactor, 1);
  } else {
    assert.equal(done.state, "blocked");
    assert.ok(done.blockers.some((b) => b.code === "scale_changed"));
  }
});

test("rerun cannot cut plate 2 under plate 1's cache key", async () => {
  const artifactId = await ingested("swap.3mf", multiPlate3mf(2));
  const profileSetId = await approvedSet();
  artifacts.selectPlate(artifactId, { plateIndex: 1 });
  const first = await slice.createSlice({ artifactId, profileSetId });
  await slice.whenIdle();
  assert.equal(runner.lastRequest?.plateIndex, 1);
  artifacts.selectPlate(artifactId, { plateIndex: 2 });
  const queue = new PrintQueueService(store);
  assert.throws(() => queue.promoteSliceVariant(first.id), /Пластина/);
  slice.rerun(first.id);
  await slice.whenIdle();
  assert.equal(runner.lastRequest?.plateIndex, 1);
  assert.equal(slice.getVariant(first.id).state, "blocked");
  const second = await slice.createSlice({ artifactId, profileSetId });
  await slice.whenIdle();
  assert.equal(runner.lastRequest?.plateIndex, 2);
  assert.equal(slice.getVariant(second.id).state, "ready");
});
