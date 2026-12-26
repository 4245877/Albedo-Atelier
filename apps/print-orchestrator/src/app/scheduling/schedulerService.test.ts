import assert from "node:assert/strict";
import { test } from "node:test";

import type { PrintQueueStore } from "../../domain/print/repositories";
import type {
  ArtifactAnalysis,
  Artifact,
  PrintTask,
  QueueEntry
} from "../../domain/print/types";
import type { ProfileRevision, ProfileSet, SliceVariant } from "../../domain/slicing/types";
import { openPrintQueueStore } from "../../infra/db/store";
import { openDatabase } from "../../infra/db/database";
import { SqlitePrintQueueStore } from "../../infra/db/repositories";
import { ANALYZER_VERSION } from "../artifacts/analyzers";
import { establishClearBed } from "../dispatch/testkit/bed";
import { PrintQueueService } from "../printQueue/printQueueService";
import { declareSourceUnits } from "../slicing/testkit/source";
import {
  SchedulerService,
  type SchedulerConfig,
  type SchedulerPrinterRef
} from "./schedulerService";

const NOW = new Date("2026-07-17T12:00:00.000Z");
const ISO = NOW.toISOString();

function store(): PrintQueueStore {
  return openPrintQueueStore(":memory:");
}

function config(over: Partial<SchedulerConfig> = {}): SchedulerConfig {
  return {
    now: () => NOW,
    runtimeAvailable: true,
    nightSafetyBufferRatio: 0.2,
    nightWindow: "21:30 – 07:30",
    farmTimeZone: "UTC",
    unknownEtaAssumptionS: 4 * 3600,
    ...over
  };
}

function makeService(
  db: PrintQueueStore,
  printers: SchedulerPrinterRef[],
  cfg: SchedulerConfig = config()
): SchedulerService {
  // Each printer's plate was confirmed empty by an operator — the only evidence
  // of a free bed. (Never once, and only if the test has not recorded its own.)
  for (const p of printers) {
    if (!db.repositories.bedCycles.latestByPrinter(p.id)) establishClearBed(db, p.id, new Date(NOW.getTime() - 60_000));
  }
  return new SchedulerService(db, () => printers, cfg);
}

function printer(id: string, over: Partial<SchedulerPrinterRef> = {}): SchedulerPrinterRef {
  return {
    id,
    name: id.toUpperCase(),
    model: id.toUpperCase(),
    protocol: "moonraker",
    material: "PLA",
    nozzleMm: 0.4,
    buildVolume: { x: 300, y: 300, z: 300 },
    online: true,
    status: "idle",
    remoteStartSupported: true,
    ams: null,
    faults: [],
    mediaPresent: null,
    telemetryAgeMs: 1000,
    materialRemainingSufficient: null,
    printingTimeLeftMs: null,
    ...over
  };
}

// ── Seed helpers ────────────────────────────────────────────────────────────

function insertGcodeTask(
  db: PrintQueueStore,
  id: string,
  over: {
    material?: string | null;
    durationS?: number | null;
    nozzle?: number | null;
    size?: [number, number, number] | null;
    unattended?: boolean;
    createdAt?: string;
    priority?: number;
  } = {}
): PrintTask {
  const repos = db.repositories;
  const artifact: Artifact = {
    id: `art_${id}`,
    kind: "gcode",
    name: `${id}.gcode`,
    source: `${id}.gcode`,
    sizeBytes: null,
    sha256: null,
    createdAt: ISO,
    updatedAt: ISO,
    version: 1,
    legacyRef: null,
    metadata: {}
  };
  repos.artifacts.insert(artifact);

  const analysis: ArtifactAnalysis = {
    id: `ana_${id}`,
    artifactId: artifact.id,
    state: "ready",
    detectedFormat: "gcode",
    verdict: "schedulable",
    analyzer: "gcode",
    analyzerVersion: "1",
    estimatedDurationS: over.durationS === undefined ? 3600 : over.durationS,
    estimatedFilamentG: 20,
    material: over.material === undefined ? "PLA" : over.material,
    nozzleDiameterMm: over.nozzle === undefined ? 0.4 : over.nozzle,
    layerHeightMm: 0.2,
    warnings: [],
    blockers: [],
    data: { size: over.size === undefined ? [100, 100, 100] : over.size },
    error: null,
    createdAt: ISO,
    updatedAt: ISO,
    version: 1,
    metadata: {}
  };
  repos.artifactAnalyses.insert(analysis);

  const task: PrintTask = {
    id,
    artifactId: artifact.id,
    sliceVariantId: null,
    sourceArtifactId: null,
    // A ready G-code task names the file it would start; without one it has no
    // executable variant and a plan placing it can no longer be confirmed.
    onDeviceFile: `${id}.gcode`,
    title: id,
    material: over.material === undefined ? "PLA" : over.material,
    targetPrinter: null,
    priority: over.priority ?? 0,
    state: "QUEUED",
    reason: null,
    night: false,
    notBefore: null,
    deadline: null,
    dayNightPreference: "any",
    pinnedPrinterId: null,
    unattendedAllowed: over.unattended === true,
    createdAt: over.createdAt ?? ISO,
    updatedAt: ISO,
    version: 1,
    legacyRef: null,
    metadata: {}
  };
  repos.tasks.insert(task);

  const entry: QueueEntry = {
    id: `qe_${id}`,
    taskId: id,
    position: 10,
    state: "WAITING",
    enqueuedAt: ISO,
    updatedAt: ISO,
    version: 1
  };
  repos.queue.insert(entry);
  return task;
}

function revision(id: string, type: ProfileRevision["type"], resolved: object): ProfileRevision {
  return {
    id,
    logicalId: `${type}:${id}`,
    type,
    name: id,
    inherits: null,
    status: "active",
    rawJson: JSON.stringify(resolved),
    rawSha256: id,
    resolvedJson: JSON.stringify(resolved),
    resolvedSha256: `${id}r`,
    orcaVersion: "2.0",
    source: null,
    warnings: [],
    blockers: [],
    createdAt: ISO,
    updatedAt: ISO,
    version: 1,
    metadata: {}
  };
}

/** Seeds a model task with a ready printer-specific slice variant + a profile set. */
function insertSlicedTask(
  db: PrintQueueStore,
  id: string,
  targetPrinterId: string,
  over: {
    approved?: boolean;
    validation?: ProfileSet["validation"];
    unattended?: boolean;
    etaS?: number;
    /** When set, bind the set/variant to a CLASS (targetPrinterId null) instead of a printer id. */
    classScoped?: string;
  } = {}
): PrintTask {
  const boundPrinterId = over.classScoped ? null : targetPrinterId;
  const boundClass = over.classScoped ?? null;
  const repos = db.repositories;
  const source: Artifact = {
    id: `art_${id}`,
    kind: "model",
    name: `${id}.stl`,
    source: `${id}.stl`,
    sizeBytes: null,
    sha256: null,
    createdAt: ISO,
    updatedAt: ISO,
    version: 1,
    legacyRef: null,
    metadata: {}
  };
  const output: Artifact = { ...source, id: `art_out_${id}`, kind: "gcode", name: `${id}.gcode` };
  repos.artifacts.insert(source);
  repos.artifacts.insert(output);
  // The source's unit is known (a 3MF declaring it): the slice's size is proven.
  declareSourceUnits(db, source.id);

  const machine = revision(`m_${id}`, "machine", {
    nozzle_diameter: "0.4",
    printable_area: "0x0,300x0,300x300,0x300",
    printable_height: "300",
    gcode_flavor: "klipper"
  });
  const process = revision(`p_${id}`, "process", { layer_height: "0.2" });
  const filament = revision(`f_${id}`, "filament", { filament_type: "PLA" });
  repos.profileRevisions.insert(machine);
  repos.profileRevisions.insert(process);
  repos.profileRevisions.insert(filament);

  const set: ProfileSet = {
    id: `pset_${id}`,
    name: `set_${id}`,
    machineRevisionId: machine.id,
    processRevisionId: process.id,
    filamentRevisionId: filament.id,
    printerId: boundPrinterId,
    printerClass: boundClass,
    validation: over.validation ?? "valid",
    approved: over.approved ?? true,
    approvedBy: over.approved === false ? null : "operator",
    approvedAt: over.approved === false ? null : ISO,
    warnings: [],
    blockers: [],
    createdAt: ISO,
    updatedAt: ISO,
    version: 1,
    metadata: {}
  };
  repos.profileSets.insert(set);

  const task: PrintTask = {
    id,
    artifactId: source.id,
    sliceVariantId: null,
    sourceArtifactId: source.id,
    onDeviceFile: null,
    title: id,
    material: "PLA",
    targetPrinter: null,
    priority: 0,
    state: "QUEUED",
    reason: null,
    night: false,
    notBefore: null,
    deadline: null,
    dayNightPreference: over.unattended ? "night" : "any",
    pinnedPrinterId: null,
    unattendedAllowed: over.unattended === true,
    createdAt: ISO,
    updatedAt: ISO,
    version: 1,
    legacyRef: null,
    metadata: {}
  };
  repos.tasks.insert(task);
  repos.queue.insert({
    id: `qe_${id}`,
    taskId: id,
    position: 10,
    state: "WAITING",
    enqueuedAt: ISO,
    updatedAt: ISO,
    version: 1
  });

  const variant: SliceVariant = {
    id: `slc_${id}`,
    taskId: id,
    sourceArtifactId: source.id,
    profileSetId: set.id,
    targetPrinterId: boundPrinterId,
    targetPrinterClass: boundClass,
    state: "ready",
    cacheKey: `ck_${id}`,
    orcaVersion: "2.0",
    workerVersion: "1",
    outputArtifactId: output.id,
    outputAnalysisId: null,
    orcaEtaS: over.etaS ?? 3600,
    filamentG: 20,
    filamentMm: 1000,
    dimensions: { size: [100, 100, 100] },
    warnings: [],
    blockers: [],
    error: null,
    startedAt: ISO,
    endedAt: ISO,
    createdAt: ISO,
    updatedAt: ISO,
    version: 1,
    metadata: {}
  };
  repos.sliceVariants.insert(variant);
  return task;
}

/** Seeds an approved machine profile set bound to a printer id (no slice) — the bed source. */
function insertApprovedMachineSet(
  db: PrintQueueStore,
  printerId: string,
  bed: { w: number; d: number; h: number } = { w: 300, d: 300, h: 300 }
): void {
  const repos = db.repositories;
  const machine = revision(`am_${printerId}`, "machine", {
    nozzle_diameter: "0.4",
    // OrcaSlicer stores printable_area as an array of "XxY" polygon points.
    printable_area: [`0x0`, `${bed.w}x0`, `${bed.w}x${bed.d}`, `0x${bed.d}`],
    printable_height: String(bed.h),
    gcode_flavor: "klipper"
  });
  const process = revision(`ap_${printerId}`, "process", { layer_height: "0.2" });
  const filament = revision(`af_${printerId}`, "filament", { filament_type: "PLA" });
  repos.profileRevisions.insert(machine);
  repos.profileRevisions.insert(process);
  repos.profileRevisions.insert(filament);
  repos.profileSets.insert({
    id: `apset_${printerId}`,
    name: `approved_${printerId}`,
    machineRevisionId: machine.id,
    processRevisionId: process.id,
    filamentRevisionId: filament.id,
    printerId,
    printerClass: null,
    validation: "valid",
    approved: true,
    approvedBy: "operator",
    approvedAt: ISO,
    warnings: [],
    blockers: [],
    createdAt: ISO,
    updatedAt: ISO,
    version: 1,
    metadata: {}
  });
}

// ── Compatibility matrix ─────────────────────────────────────────────────────

test("compatibility matrix: a matching gcode task is compatible; a nozzle mismatch is blocked", () => {
  const db = store();
  insertGcodeTask(db, "t1");
  const svc = makeService(db, [printer("p1"), printer("p2", { nozzleMm: 0.6 })]);
  const matrix = svc.compatibilityMatrix();
  const row = matrix.rows.find((r) => r.taskId === "t1")!;
  assert.equal(row.results.find((r) => r.printerId === "p1")!.verdict, "compatible");
  const p2 = row.results.find((r) => r.printerId === "p2")!;
  assert.equal(p2.verdict, "blocked");
  assert.ok(p2.blockers.some((b) => b.code === "nozzle_mismatch"));
});

test("compatibility matrix: a material clash is blocked; stale telemetry is review", () => {
  const db = store();
  insertGcodeTask(db, "t1", { material: "PETG" });
  const svc = makeService(db, [
    printer("p1", { material: "PLA" }),
    printer("p2", { material: "PETG", telemetryAgeMs: 10 * 60_000 })
  ]);
  const row = svc.compatibilityMatrix().rows[0];
  assert.equal(row.results.find((r) => r.printerId === "p1")!.verdict, "blocked");
  const p2 = row.results.find((r) => r.printerId === "p2")!;
  assert.equal(p2.verdict, "review");
  assert.ok(p2.reviews.some((r) => r.code === "telemetry_stale"));
});

test("compatibility: a model with no ready slice is blocked (slice_missing)", () => {
  const db = store();
  // A model task with no slice variant at all.
  const repos = db.repositories;
  repos.artifacts.insert({
    id: "art_m",
    kind: "model",
    name: "m.stl",
    source: "m.stl",
    sizeBytes: null,
    sha256: null,
    createdAt: ISO,
    updatedAt: ISO,
    version: 1,
    legacyRef: null,
    metadata: {}
  });
  repos.tasks.insert({
    id: "m1",
    artifactId: "art_m",
    sliceVariantId: null,
    sourceArtifactId: null,
    onDeviceFile: null,
    title: "m1",
    material: "PLA",
    targetPrinter: null,
    priority: 0,
    state: "QUEUED",
    reason: null,
    night: false,
    notBefore: null,
    deadline: null,
    dayNightPreference: "any",
    pinnedPrinterId: null,
    unattendedAllowed: false,
    createdAt: ISO,
    updatedAt: ISO,
    version: 1,
    legacyRef: null,
    metadata: {}
  });
  repos.queue.insert({ id: "qe_m1", taskId: "m1", position: 10, state: "WAITING", enqueuedAt: ISO, updatedAt: ISO, version: 1 });
  const svc = makeService(db, [printer("p1")]);
  const r = svc.compatibilityMatrix().rows[0].results[0];
  assert.equal(r.verdict, "blocked");
  assert.ok(r.blockers.some((b) => b.code === "slice_missing"));
  assert.equal(new PrintQueueService(db).getTaskDetail("m1").fileInfo.kind, "model");
  assert.ok(!svc.dispatchEligibility({ taskId: "m1", printerId: "p1", mode: "manual" })
    .reasons.some((r) => r.code === "NO_FILE"));
});

test("device path, legacy metadata and legacy artifact source are recognized without guessing a title", () => {
  const db = store();
  const q = new PrintQueueService(db);
  const svc = makeService(db, [printer("p1")]);
  const task = q.addTask({ title: "other.gcode" }).task;
  const onDevice = db.repositories.tasks.update({ ...task, onDeviceFile: "remote/job.gcode" });
  assert.deepEqual(q.getTaskDetail(task.id).fileInfo, { kind: "device", path: "remote/job.gcode" });
  assert.equal(q.projectLegacyQueue()[0].file, "remote/job.gcode");
  const gate = () => svc.dispatchEligibility({ taskId: task.id, printerId: "p1", mode: "manual" });
  assert.ok(!gate().reasons.some((r) => ["NO_FILE", "SLICE_VARIANT_MISSING"].includes(r.code)));
  const legacy = db.repositories.tasks.update({ ...onDevice, onDeviceFile: null, metadata: { file: " legacy.gcode " } });
  assert.equal(q.getTaskDetail(task.id).fileInfo.path, "legacy.gcode");
  assert.ok(!gate().reasons.some((r) => r.code === "NO_FILE"));
  const artifact = q.createTask({ title: task.title, file: "old.gcode" }).artifact!;
  db.repositories.tasks.update({ ...legacy, artifactId: artifact.id, metadata: { file: "  " } });
  assert.equal(q.getTaskDetail(task.id).fileInfo.path, "old.gcode");
  db.repositories.artifacts.update({ ...artifact, sha256: "a".repeat(64), source: "blob/storage/key" });
  assert.equal(q.getTaskDetail(task.id).fileInfo.path, null);
  assert.ok(gate().reasons.some((r) => r.code === "BAD_FILE_PATH"));
});

test("compatibility: a quarantined profile set behind a ready slice is blocked", () => {
  const db = store();
  insertSlicedTask(db, "q1", "p1", { validation: "blocked", approved: false });
  const svc = makeService(db, [printer("p1")]);
  const r = svc.compatibilityMatrix().rows[0].results[0];
  assert.equal(r.verdict, "blocked");
  assert.ok(r.blockers.some((b) => b.code === "profileset_quarantined"));
});

test("compatibility: a class-scoped slice matches only a same-class printer, never any printer", () => {
  const db = store();
  // A model task whose only ready slice is class-scoped ("k2"), not bound to a printer id.
  insertSlicedTask(db, "c1", "unused", { classScoped: "k2" });
  const svc = makeService(db, [
    printer("same", { printerClass: "k2" }),
    printer("other", { printerClass: "a1" }),
    printer("classless") // no printerClass at all
  ]);
  const row = svc.compatibilityMatrix().rows.find((r) => r.taskId === "c1")!;

  // Same class → the slice is found → compatible.
  assert.equal(row.results.find((r) => r.printerId === "same")!.verdict, "compatible");
  // Different class → the slice is NOT its slice → blocked on slice_missing.
  const other = row.results.find((r) => r.printerId === "other")!;
  assert.equal(other.verdict, "blocked");
  assert.ok(other.blockers.some((b) => b.code === "slice_missing"));
  // A class-less printer never matches a null-target variant (fail-closed).
  const classless = row.results.find((r) => r.printerId === "classless")!;
  assert.equal(classless.verdict, "blocked");
  assert.ok(classless.blockers.some((b) => b.code === "slice_missing"));
});

test("compatibility: an unknown ETA yields eta.seconds null (never fabricated)", () => {
  const db = store();
  insertGcodeTask(db, "t1", { durationS: null });
  const svc = makeService(db, [printer("p1")]);
  const r = svc.compatibilityMatrix().rows[0].results[0];
  assert.equal(r.eta.seconds, null);
  assert.equal(r.eta.source, "unknown");
});

// ── Plans ─────────────────────────────────────────────────────────────────────

test("buildDraftPlan places a task and stores a full explanation", () => {
  const db = store();
  insertGcodeTask(db, "t1");
  const svc = makeService(db, [printer("p1"), printer("p2")]);
  const detail = svc.buildDraftPlan({ name: "batch" });
  assert.equal(detail.plan.state, "DRAFT");
  assert.equal(detail.plan.revision, 1);
  assert.equal(detail.assignments.length, 1);
  const a = detail.assignments[0];
  assert.equal(a.assignment.state, "PROPOSED");
  assert.ok(a.explanation);
  assert.ok(typeof a.explanation?.reason === "string");
  assert.equal(a.explanation?.etaSource, "gcode_analysis");
});

test("confirmPlan moves DRAFT → ACTIVE and a repeat is idempotent (no duplicate assignments)", () => {
  const db = store();
  insertGcodeTask(db, "t1");
  const svc = makeService(db, [printer("p1")]);
  const draft = svc.buildDraftPlan();
  const confirmed = svc.confirmPlan(draft.plan.id);
  assert.equal(confirmed.plan.state, "ACTIVE");
  assert.ok(confirmed.plan.confirmedAt);

  // A retried confirmation must not mint a second set of assignments — the
  // request is the same intent, not a new one (§6.2).
  assert.throws(() => svc.confirmPlan(draft.plan.id, undefined, draft.plan.version), /уже подтверждён/);
  const again = svc.confirmPlan(draft.plan.id, undefined, confirmed.plan.version);
  assert.equal(again.plan.state, "ACTIVE");
  assert.equal(again.plan.version, confirmed.plan.version, "no second write");
  assert.equal(again.assignments.length, confirmed.assignments.length);
  assert.equal(db.repositories.assignments.listByPlan(draft.plan.id).length, confirmed.assignments.length);
});

test("confirmPlan freezes the executable binding on every assignment", () => {
  const db = store();
  insertGcodeTask(db, "t1");
  const svc = makeService(db, [printer("p1")]);
  const confirmed = svc.confirmPlan(svc.buildDraftPlan().plan.id);

  const binding = confirmed.assignments[0].assignment.binding;
  assert.equal(binding.artifactId, "art_t1", "the exact executable artifact");
  assert.equal(binding.expectedRemotePath, "t1.gcode", "the exact file to start");
  assert.equal(binding.planRevision, confirmed.plan.revision);
  assert.ok(binding.plannedStartAt, "the scheduled start travels with the assignment");

  // The confirmation is journalled with the full identity, not just "confirmed".
  const audit = db.repositories.audit
    .listByEntity("assignment", confirmed.assignments[0].assignment.id)
    .find((e) => e.action === "binding_confirmed");
  assert.ok(audit, "the binding confirmation is auditable");
  assert.equal((audit?.detail as { expectedRemotePath?: unknown }).expectedRemotePath, "t1.gcode");
});

test("a task with no executable variant cannot be confirmed into a plan", () => {
  const db = store();
  const task = insertGcodeTask(db, "t1");
  // Strip the on-device file: the task is queued but there is nothing to start.
  db.repositories.tasks.update({ ...task, onDeviceFile: null, updatedAt: ISO });
  const svc = makeService(db, [printer("p1")]);
  const draft = svc.buildDraftPlan();

  assert.throws(
    () => svc.confirmPlan(draft.plan.id),
    (e: unknown) => e instanceof Error && /нельзя подтвердить/.test(e.message)
  );
  assert.equal(db.repositories.plans.getById(draft.plan.id)?.state, "DRAFT", "nothing was confirmed");
});

test("recomputePlan creates a new DRAFT revision, supersedes the old draft, and keeps stability", () => {
  const db = store();
  insertGcodeTask(db, "t1");
  const svc = makeService(db, [printer("p1"), printer("p2")]);
  const first = svc.buildDraftPlan();
  const firstPrinter = first.assignments[0].assignment.printerId;
  const second = svc.recomputePlan(first.plan.id);

  assert.equal(second.plan.revision, 2);
  assert.equal(second.plan.basePlanId, first.plan.id);
  assert.equal(second.plan.state, "DRAFT");
  // The superseded draft is cancelled.
  assert.equal(db.repositories.plans.getById(first.plan.id)?.state, "CANCELLED");
  // Stability keeps the task on the same printer.
  assert.equal(second.assignments[0].assignment.printerId, firstPrinter);
  assert.ok(second.assignments[0].explanation?.scoreBreakdown.some((c) => c.label === "стабильность плана"));
});

test("a confirmed plan is not modified by a recompute (a new draft is created instead)", () => {
  const db = store();
  insertGcodeTask(db, "t1");
  const svc = makeService(db, [printer("p1")]);
  const draft = svc.buildDraftPlan();
  const confirmed = svc.confirmPlan(draft.plan.id);
  const recomputed = svc.recomputePlan(confirmed.plan.id);
  // The confirmed plan is untouched; recompute produced a separate new draft.
  assert.equal(db.repositories.plans.getById(confirmed.plan.id)?.state, "ACTIVE");
  assert.equal(recomputed.plan.state, "DRAFT");
  assert.notEqual(recomputed.plan.id, confirmed.plan.id);
});

test("buildDraftPlan honours a pin and records it in the explanation", () => {
  const db = store();
  const task = insertGcodeTask(db, "t1");
  db.repositories.tasks.update({ ...task, pinnedPrinterId: "p2" });
  const svc = makeService(db, [printer("p1"), printer("p2")]);
  const detail = svc.buildDraftPlan();
  assert.equal(detail.assignments[0].assignment.printerId, "p2");
});

// ── Night candidates ─────────────────────────────────────────────────────────

// A forecast needs the same identity and analysis evidence as a night launch.
// The generic planning fixtures intentionally omit them.
function nightFile(db: PrintQueueStore, id: string, durationS = 3600) {
  const task = insertGcodeTask(db, id, { unattended: true, durationS });
  const repos = db.repositories;
  const artifact = repos.artifacts.getById(task.artifactId!)!;
  repos.artifacts.update({ ...artifact, sha256: "1".repeat(64) });
  const analysis = repos.artifactAnalyses.latestForArtifact(artifact.id)!;
  repos.artifactAnalyses.update({ ...analysis, analyzerVersion: ANALYZER_VERSION,
    data: { ...analysis.data, printerModel: "P1" }, metadata: { analyzedSha256: "1".repeat(64) } });
  return repos.tasks.update({ ...task, night: true, dayNightPreference: "night" });
}

test("night candidates: eligible tasks compete for one slot per printer, buffered + preliminary", () => {
  const db = store();
  nightFile(db, "n1");
  nightFile(db, "n2", 7200);
  const svc = makeService(db, [printer("p1", { materialRemainingSufficient: true })]);
  const report = svc.nightCandidates();
  assert.equal(report.candidates.length, 1, JSON.stringify(report.rejected));
  const chosen = report.candidates[0];
  assert.equal(chosen.printerId, "p1");
  assert.ok(chosen.preliminary);
  assert.equal(chosen.bufferedEtaSeconds, Math.round((chosen.taskId === "n2" ? 7200 : 3600) * 1.2));
  assert.ok(report.rejected.some((r) => r.reasons.some((x) => /одна печать на принтер/.test(x))));
});

test("night candidates: unknown remaining material fails the gate (never assumed sufficient)", () => {
  const db = store();
  insertSlicedTask(db, "n1", "p1", { unattended: true });
  const svc = makeService(db, [printer("p1", { materialRemainingSufficient: null })]);
  const report = svc.nightCandidates();
  assert.equal(report.candidates.length, 0);
  assert.ok(
    report.rejected[0].reasons.some((r) => /остаток материала/.test(r)),
    "material sufficiency unknown is surfaced"
  );
});

test("night candidates: a task without unattended permission is never eligible", () => {
  const db = store();
  insertSlicedTask(db, "n1", "p1", { unattended: false });
  const svc = makeService(db, [printer("p1", { materialRemainingSufficient: true })]);
  const report = svc.nightCandidates();
  assert.equal(report.candidates.length, 0);
});

// ── #1 build volume from the approved machine profile ──────────────────────────

test("a G-code task fits when the bed comes from the printer's approved machine profile", () => {
  const db = store();
  insertGcodeTask(db, "g1"); // 100³ model, PLA, 0.4 nozzle, no slice
  insertApprovedMachineSet(db, "p1", { w: 300, d: 300, h: 300 });
  // The printer carries no explicit config build volume → the profile is the source.
  const svc = makeService(db, [printer("p1", { buildVolume: null })]);
  const r = svc.compatibilityMatrix().rows[0].results[0];
  assert.equal(r.verdict, "compatible");
  assert.ok(!r.reviews.some((x) => x.code === "build_volume_unknown"), "bed is known from the profile");
});

test("a config build volume that disagrees with the profile is a review, not silent", () => {
  const db = store();
  insertGcodeTask(db, "g1");
  insertApprovedMachineSet(db, "p1", { w: 300, d: 300, h: 300 });
  // Config says a smaller (but still fitting) bed than the profile → conflict review.
  const svc = makeService(db, [printer("p1", { buildVolume: { x: 250, y: 250, z: 250 } })]);
  const r = svc.compatibilityMatrix().rows[0].results[0];
  assert.equal(r.verdict, "review");
  assert.deepEqual(r.profileVolume, { x: 300, y: 300, z: 300 });
  assert.ok(r.reviews.some((x) => x.code === "build_volume_conflict"));
});

// ── #2/#3 night gate: ready G-code + operator material override ─────────────────

test("night: a ready G-code task with a material override is eligible (no slice/profile needed)", () => {
  const db = store();
  const job = nightFile(db, "n1"); // gcode, clean analysis, ETA 3600, no slice
  db.repositories.tasks.update({ ...job, pinnedPrinterId: "p1" });
  const svc = makeService(db, [printer("p1")]);
  // Unknown remaining material → rejected.
  assert.equal(svc.nightCandidates().candidates.length, 0);
  // The operator asserts enough filament → the candidate clears the gate.
  svc.setMaterialOverride("p1", { coverageHours: 10 });
  const report = svc.nightCandidates();
  assert.equal(report.candidates.length, 1);
  assert.equal(report.candidates[0].taskId, "n1");
  assert.equal(report.candidates[0].canStartNow, false);
  assert.ok(report.candidates[0].startBlockers.some((reason) => reason.includes("вне ночного окна")));
});

test("setMaterialOverride refuses a printer the farm does not know", () => {
  const db = store();
  const svc = makeService(db, [printer("p1")]);
  assert.throws(() => svc.setMaterialOverride("ghost-9000", { coverageHours: 5 }), /конфигурации фермы/);
});

// ── #4 confirm supersede + revalidate ──────────────────────────────────────────

test("confirmPlan supersedes the previous ACTIVE plan — never two live plans at once", () => {
  const db = store();
  insertGcodeTask(db, "t1");
  const svc = makeService(db, [printer("p1")]);
  const first = svc.confirmPlan(svc.buildDraftPlan().plan.id);
  const second = svc.confirmPlan(svc.buildDraftPlan().plan.id);
  assert.equal(second.plan.state, "ACTIVE");
  assert.equal(db.repositories.plans.getById(first.plan.id)?.state, "CANCELLED");
  assert.equal(db.repositories.plans.list().filter((p) => p.state === "ACTIVE").length, 1);
});

test("empty or unverifiable drafts leave ACTIVE intact, including manual-only freezes", () => {
  const db = store();
  const q = new PrintQueueService(db);
  const printers = [printer("p1")];
  const svc = makeService(db, printers);
  const first = insertGcodeTask(db, "far");
  db.repositories.tasks.update({ ...first, notBefore: new Date(NOW.getTime() + 5 * 3600_000).toISOString() });
  const active = svc.confirmPlan(svc.buildDraftPlan().plan.id);
  assert.equal(active.assignments.length, 1);
  printers[0].online = false;
  printers[0].status = "offline";
  printers[0].jobsSupported = false;
  const empty = svc.recomputeRecommendations("manual");
  assert.equal(empty.assignments.length + empty.frozen.length, 0);
  assert.equal(empty.canConfirm, false);
  assert.throws(() => svc.confirmPlan(empty.plan.id, undefined, empty.plan.version), /нет назначений/);
  const legacy = db.repositories.plans.update({ ...empty.plan, metadata: {
    unplaced: [{ taskId: "cancelled", title: "Shelf" }], timeline: [{ printerId: "removed" }]
  } });
  assert.equal(svc.getPlan(legacy.id).staleness.stale, true);
  assert.throws(() => svc.confirmPlan(legacy.id, undefined, legacy.version), /устарел/);
  assert.equal(svc.getPlan(active.plan.id).plan.state, "ACTIVE");
  assert.deepEqual(db.repositories.assignments.getById(active.assignments[0].assignment.id), active.assignments[0].assignment);
  printers.push(printer("p2"));
  q.pinPrinter(first.id, "p1");
  const manual = q.addTask({ title: "Manual" }).task;
  q.assignTask(manual.id, "p2");
  const manualOnly = svc.recomputeRecommendations("manual");
  assert.equal(manualOnly.frozen.length, 1);
  assert.equal(manualOnly.assignments.length, 0);
  assert.equal(manualOnly.canConfirm, false);
  assert.throws(() => svc.confirmPlan(manualOnly.plan.id), /нет назначений/);
  assert.equal(svc.getPlan(active.plan.id).plan.state, "ACTIVE");
});

test("same revision, changed draft version and changed ACTIVE are independently checked", () => {
  const db = store();
  const svc = makeService(db, [printer("p1")]);
  insertGcodeTask(db, "near");
  const active = svc.confirmPlan(svc.buildDraftPlan().plan.id);
  const older = svc.recomputeRecommendations("manual");
  const newer = svc.recomputeRecommendations("manual");
  assert.equal(newer.plan.revision, older.plan.revision);
  assert.equal(newer.plan.createdAt, older.plan.createdAt);
  assert.equal(svc.getPlan(older.plan.id).staleness.stale, true);
  assert.throws(() => svc.confirmPlan(older.plan.id, undefined, older.plan.version), /устарел/);
  assert.equal(newer.canConfirm, true, "a real frozen carry is enough");
  const changed = db.repositories.plans.update({ ...newer.plan, name: "edited" });
  assert.throws(() => svc.confirmPlan(changed.id, undefined, newer.plan.version), /Версия черновика/);
  const current = svc.getPlan(active.plan.id).plan;
  db.repositories.plans.update({ ...current, name: "changed active" });
  assert.match(svc.getPlan(changed.id).staleness.reason!, /действующий план/);
  assert.throws(() => svc.confirmPlan(changed.id, undefined, changed.version), /действующий план/);
  assert.equal(svc.getPlan(active.plan.id).plan.state, "ACTIVE");
  const fresh = svc.recomputeRecommendations("manual");
  const wrongBase = db.repositories.plans.update({ ...fresh.plan, basePlanId: older.plan.id });
  assert.equal(svc.getPlan(wrongBase.id).canConfirm, false);
  assert.throws(() => svc.confirmPlan(wrongBase.id, undefined, wrongBase.version), /действующий план/);
});

test("an edit of a proposed assignment cannot bypass the draft version check", () => {
  const db = store();
  const svc = makeService(db, [printer("p1"), printer("p2")]);
  insertGcodeTask(db, "placed");
  const { plan, assignments } = svc.buildDraftPlan();
  const { assignment } = assignments[0];
  db.repositories.assignments.update({ ...assignment, printerId: assignment.printerId === "p1" ? "p2" : "p1" });
  assert.match(svc.getPlan(plan.id).staleness.reason!, /назначения черновика/);
  assert.throws(() => svc.confirmPlan(plan.id, undefined, plan.version), /назначения черновика/);
  assert.equal(svc.getPlan(plan.id).plan.state, "DRAFT");
});

test("unplaced queue changes and printer changes after viewing reject the same draft at read and confirm", () => {
  const db = store();
  const q = new PrintQueueService(db);
  const printers = [printer("p1"), printer("unused", { jobsSupported: false })];
  const svc = makeService(db, printers);
  insertGcodeTask(db, "live");
  const active = svc.confirmPlan(svc.buildDraftPlan().plan.id);
  const unplaced = q.addTask({ title: "Shelf.gcode" });
  const changedAfterView = (change: () => void, reason: RegExp) => {
    const { plan } = svc.recomputeRecommendations("manual");
    assert.equal(svc.getPlan(plan.id).canConfirm, true);
    change();
    assert.throws(() => svc.confirmPlan(plan.id, undefined, plan.version), reason);
    const read = svc.getPlan(plan.id);
    assert.equal(read.canConfirm, false);
    assert.match(read.staleness.reason!, reason);
    assert.equal(svc.getPlan(active.plan.id).plan.state, "ACTIVE");
    assert.equal(db.repositories.assignments.getById(active.assignments[0].assignment.id)?.planId, active.plan.id);
  };
  changedAfterView(() => q.pinPrinter(unplaced.task.id, "p1"), /очередь/);
  changedAfterView(() => q.unpinPrinter(unplaced.task.id), /очередь/);
  changedAfterView(() => q.reorderTask(unplaced.task.id, 0, unplaced.queueEntry!.version), /очередь/);
  changedAfterView(() => q.cancelTask(unplaced.task.id), /очередь/);
  changedAfterView(() => q.addTask({ title: "Cable.gcode" }), /очередь/);
  changedAfterView(() => printers.pop(), /принтеров/);
  changedAfterView(() => { printers[0].nozzleMm = 0.6; }, /принтеров/);
  changedAfterView(() => { printers[0].jobsSupported = false; }, /не принимает задания/);
});

test("confirmPlan refuses a draft whose task is no longer schedulable (409)", () => {
  const db = store();
  insertGcodeTask(db, "t1");
  const svc = makeService(db, [printer("p1")]);
  const draft = svc.buildDraftPlan();
  assert.equal(draft.assignments.length, 1);
  // The task leaves the schedulable set after the draft was built.
  const task = db.repositories.tasks.getById("t1")!;
  db.repositories.tasks.update({ ...task, state: "CANCELLED" });
  assert.throws(() => svc.confirmPlan(draft.plan.id), /устарел/);
});

// ── #5 free-time from telemetry + confirmed assignments ─────────────────────────

test("polling a draft keeps its placements and original ETA while telemetry counts down", () => {
  const db = store();
  insertGcodeTask(db, "waiting");
  const busy = printer("busy", { status: "printing", printingTimeLeftMs: 600_000 });
  let now = NOW;
  const svc = makeService(db, [busy], config({ now: () => now }));
  const draft = svc.buildDraftPlan();
  assert.ok(draft.canConfirm);
  for (const elapsed of [8_000, 60_000, 240_000]) {
    now = new Date(NOW.getTime() + elapsed);
    busy.telemetryAgeMs = elapsed % 3_000;
    busy.printingTimeLeftMs = 600_000 - elapsed;
    assert.deepEqual(svc.getPlan(draft.plan.id), draft);
  }
  assert.deepEqual(svc.listPlans(), [draft.plan]);
  assert.equal(svc.confirmPlan(draft.plan.id, undefined, draft.plan.version).plan.state, "ACTIVE");
});

test("a printer currently printing pushes the task start past its remaining time", () => {
  const db = store();
  insertGcodeTask(db, "t1", { durationS: 3600 });
  const svc = makeService(db, [printer("p1", { status: "printing", printingTimeLeftMs: 2 * 3600 * 1000 })]);
  const ex = svc.buildDraftPlan().assignments[0].explanation!;
  assert.ok(ex.startMs >= NOW.getTime() + 2 * 3600 * 1000 - 1000, "starts after the current print finishes");
});

test("a printing printer with unknown remaining time takes nothing (release is unknown, not estimated)", () => {
  const db = store();
  insertGcodeTask(db, "t1", { durationS: 3600 });
  const svc = makeService(db, [printer("p1", { status: "printing", printingTimeLeftMs: null })]);
  const plan = svc.buildDraftPlan();
  // The old behaviour advanced free-time by a 4-hour assumption and warned. That
  // assumption is a promise nothing can keep, so the work now stays unplaced with
  // a stable code instead.
  assert.equal(plan.assignments.length, 0);
  assert.equal(plan.unplaced[0].code, "PRINTER_RELEASE_UNKNOWN");
  assert.equal(plan.timeline[0].releaseAtMs, null);
  assert.equal(plan.timeline[0].releaseCode, "MACHINE_BUSY_UNKNOWN");
});

test("night gate: a printer physically printing with no bed cycle is not a clear bed", () => {
  const db = store();
  insertGcodeTask(db, "n1", { unattended: true });
  const svc = makeService(db, [printer("p1", { status: "printing", printingTimeLeftMs: null })]);
  svc.setMaterialOverride("p1", { coverageHours: 10 });
  const report = svc.nightCandidates();
  assert.equal(report.candidates.length, 0);
  assert.ok(report.rejected.some((r) => r.reasons.some((x) => /стол не свободен/.test(x))));
});

// ── active/UNKNOWN run holds the printer even when telemetry reads idle ──────────

test("a printer held by an UNKNOWN canonical run is never a night candidate (fail-closed on UNKNOWN)", () => {
  const db = store();
  insertGcodeTask(db, "n1", { unattended: true });
  // Telemetry reads idle+fresh, but a canonical UNKNOWN run holds the printer — the
  // run must win: an UNKNOWN outcome holds the printer and is never treated as free.
  const svc = makeService(db, [printer("p1", { status: "idle", activeRunState: "UNKNOWN" })]);
  svc.setMaterialOverride("p1", { coverageHours: 10 });
  const report = svc.nightCandidates();
  assert.equal(report.candidates.length, 0);
  assert.ok(report.rejected.some((r) => r.reasons.some((x) => /состояние стола неизвестно/.test(x))));
});

test("a printer held by a PENDING run is never planned as free-now", () => {
  const db = store();
  insertGcodeTask(db, "t1", { durationS: 3600 });
  // Telemetry idle, but a canonical PENDING run (a dispatch reservation) holds it.
  // Nothing knows when that ends, so the printer takes no work at all.
  const svc = makeService(db, [printer("p1", { status: "idle", activeRunState: "PENDING" })]);
  const plan = svc.buildDraftPlan();
  assert.equal(plan.assignments.length, 0, "not planned as free-now");
  assert.equal(plan.unplaced[0].code, "PRINTER_RELEASE_UNKNOWN");
  assert.equal(plan.timeline[0].releaseCode, "MACHINE_BUSY_UNKNOWN");
});

// ── night gate ETA goes through the same resolver as the compatibility matrix ────

test("night gate: a non-positive slice/gcode ETA is unknown, never a known/negative night ETA", () => {
  const db = store();
  // Bad analysis data: a non-positive duration must resolve to unknown (like the
  // compatibility matrix), not sneak through as a known ETA with a negative buffer.
  insertGcodeTask(db, "n1", { unattended: true, durationS: -1 });
  const svc = makeService(db, [printer("p1", { materialRemainingSufficient: true })]);
  const report = svc.nightCandidates();
  assert.equal(report.candidates.length, 0);
  assert.ok(report.rejected.some((r) => r.reasons.some((x) => /длительность печати неизвестна/.test(x))));
});

// ── #13 / #14 planning hygiene ──────────────────────────────────────────────────

test("an ASSIGNED task is excluded from planning and the compatibility matrix", () => {
  const db = store();
  const task = insertGcodeTask(db, "t1");
  db.repositories.tasks.update({ ...task, state: "ASSIGNED" });
  const svc = makeService(db, [printer("p1")]);
  assert.equal(svc.buildDraftPlan().assignments.length, 0);
  assert.equal(svc.compatibilityMatrix().rows.length, 0);
});

test("building a fresh draft supersedes an earlier outstanding draft (no orphans)", () => {
  const db = store();
  insertGcodeTask(db, "t1");
  const svc = makeService(db, [printer("p1")]);
  const first = svc.buildDraftPlan();
  const second = svc.buildDraftPlan();
  assert.equal(db.repositories.plans.getById(first.plan.id)?.state, "CANCELLED");
  assert.equal(second.plan.state, "DRAFT");
  assert.equal(db.repositories.plans.list().filter((p) => p.state === "DRAFT").length, 1);
});

test("night forecast uses the actual remaining window and dispatch rounding, including coverage", () => {
  const db = store();
  const job = nightFile(db, "edge");
  let now = new Date("2026-07-18T06:18:00Z"); // exactly 72 minutes remain
  const svc = makeService(db, [
    printer("k2", { model: "P1" }), printer("a1", { model: "P1" }), printer("x", { jobsSupported: false })
  ], config({ now: () => now }));
  for (const id of ["k2", "a1", "x"]) svc.setMaterialOverride(id, { coverageHours: 1.2 });
  const edge = svc.nightCandidates();
  assert.equal(edge.candidates.length, 1, JSON.stringify(edge.rejected));
  assert.equal(edge.candidates[0].bufferedEtaSeconds, 72 * 60);
  assert.equal(edge.candidates[0].canStartNow, false);
  assert.match(edge.candidates[0].startBlockers.join(), /принтер не назначен/);
  assert.equal(edge.rejected.length, 2);
  assert.ok(edge.rejected.find((r) => r.printerId === "x")?.reasons.some((reason) => /наблюден/.test(reason)));
  const pinned = db.repositories.tasks.update({ ...job, pinnedPrinterId: "k2" });
  const selected = svc.nightCandidates().candidates;
  assert.deepEqual(selected.map((c) => c.printerId), ["k2"]);
  const dispatch = svc.dispatchEligibility({ taskId: job.id, printerId: "k2", mode: "night" });
  assert.deepEqual(selected[0].startBlockers, dispatch.reasons.filter((r) => r.severity === "blocker").map((r) => r.message));
  assert.equal(selected[0].canStartNow, false, "device file has not been verified");
  now = new Date("2026-07-18T06:19:00Z");
  const short = svc.nightCandidates();
  assert.equal(short.candidates.length, 0);
  assert.ok(short.rejected[0].reasons.some((reason) => /оставшиеся 71/.test(reason)));
  now = new Date("2026-07-18T06:18:00Z");
  const any = db.repositories.tasks.update({ ...pinned, dayNightPreference: "any", night: false });
  assert.equal(svc.nightCandidates().candidates.length, 0);
  db.repositories.tasks.update({ ...any, dayNightPreference: "night", night: true, unattendedAllowed: false });
  assert.equal(svc.nightCandidates().candidates.length, 0);
});

test("a missing pin, incompatible nozzle and stale telemetry do not receive night slots", () => {
  const db = store();
  const job = nightFile(db, "night-ready");
  const p = { model: "P1", materialRemainingSufficient: true };
  const svc = makeService(db, [printer("large", { ...p, nozzleMm: 0.6 }), printer("old", { ...p, telemetryAgeMs: 99999999 })]);
  assert.equal(svc.nightCandidates().candidates.length, 0);
  db.repositories.tasks.update({ ...job, pinnedPrinterId: "missing" });
  assert.equal(makeService(db, [printer("p", p)]).nightCandidates().candidates.length, 0);
});

test("outside the window a forecast still has to fit the whole night, with the dispatch buffer", () => {
  const db = store();
  nightFile(db, "too-long", 501 * 60);
  const svc = makeService(db, [printer("p1", { materialRemainingSufficient: true })]);
  const report = svc.nightCandidates();
  assert.equal(report.candidates.length, 0);
  assert.match(report.rejected[0].reasons.join(), /длиннее всего ночного окна/);
});

test("a spool that covers the unbuffered job but not the reserve is insufficient", () => {
  const db = store();
  nightFile(db, "one-hour");
  const svc = makeService(db, [printer("p1")]);
  svc.setMaterialOverride("p1", { coverageHours: 1 });
  const report = svc.nightCandidates();
  assert.equal(report.candidates.length, 0);
  assert.match(report.rejected[0].reasons.join(), /недостаточно материала/);
});

test("night forecast reads coverage once per printer without writing or changing dispatch eligibility", (t) => {
  const sqlite = openDatabase(":memory:");
  const db = new SqlitePrintQueueStore(sqlite);
  t.after(() => db.close());
  const job = nightFile(db, "fits");
  db.repositories.tasks.update({ ...job, pinnedPrinterId: "p1" });
  nightFile(db, "long", 7200);
  const svc = makeService(db, [printer("p1")]);
  const launch = () => svc.dispatchEligibility({ taskId: job.id, printerId: "p1", mode: "night" });
  const original = launch();
  assert.equal(svc.nightCandidates().candidates.length, 0);
  svc.setMaterialOverride("p1", { coverageHours: 1.2 });
  const reads = t.mock.method(db.repositories.materialOverrides, "listByPrinter");
  sqlite.exec("PRAGMA query_only = ON");
  const report = svc.nightCandidates();
  assert.deepEqual(report.candidates.map((c) => c.taskId), ["fits"]);
  assert.match(report.rejected[0].reasons.join(), /недостаточно материала/);
  assert.deepEqual(svc.nightCandidates(), report);
  assert.equal(reads.mock.callCount(), 2);
  assert.deepEqual(launch(), original);
});
