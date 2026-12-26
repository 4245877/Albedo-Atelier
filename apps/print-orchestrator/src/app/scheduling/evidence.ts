import { ACTIVE_RUN_STATES, type PrintRunState } from "../../domain/print/types";
import type {
  Artifact,
  ArtifactAnalysis,
  BedCycle,
  BedCycleState,
  Metadata,
  PrintTask
} from "../../domain/print/types";
import {
  evaluateCompatibility,
  type CompatibilityEvidence,
  type CompatibilityPrinterInput,
  type CompatibilityResult,
  type CompatibilityTaskInput,
  type Dimensions
} from "../../domain/scheduling/compatibility";
import { OPERATION_LABELS } from "../../domain/operations/states";
import { resolveBedOccupancy } from "../../domain/print/bedOccupancy";
import { OPEN_OPERATION_STATES } from "../../domain/operations/types";
import { taskFileInfo } from "../../domain/print/taskFile";
import { readModelScale, resolveSliceScale, type ResolvedModelScale } from "../../domain/print/modelScale";
import { evaluateSliceScale, readPinnedSliceScale, type SliceScaleStatus } from "../../domain/slicing/sliceScaleProvenance";
import { verifySlicedScale } from "../../domain/slicing/scaleVerification";
import { readSourceGeometry } from "../slicing/sourceGeometry";
import { selectedPlate, type PlateView } from "../../domain/print/plateSelection";
import { resolveUnits } from "../../domain/shared/units";
import { readFilament, readMachine } from "../../domain/slicing/orcaProfile";
import type { ProfileSet, SliceVariant } from "../../domain/slicing/types";
import { settingsOf } from "../slicing/profileService";
import type { SchedulerContext } from "./context";
import type { CompatibilityMatrix, SchedulerPrinterRef } from "./types";

/** What {@link EvidenceResolver.resolveEvidence} assembles for one (task, printer). */
export interface ResolvedEvidence {
  taskInput: CompatibilityTaskInput;
  file: string | null;
  evidence: CompatibilityEvidence;
  buildVolume: Dimensions | null;
  profileVolume: Dimensions | null;
  volumeFromSlice: boolean;
  /** The rows behind the evidence, so the dispatch layer re-reads nothing. */
  artifact: Artifact | null;
  analysis: ArtifactAnalysis | null;
  /** The ready slice variant targeting this printer, when one exists. */
  variant: SliceVariant | null;
  /** Live bed-cycle row for the printer (null when nothing is tracked). */
  bedCycle: BedCycle | null;
}

/**
 * Evidence resolution: assembles the live facts the pure scheduling domain
 * decides over — ready slice variants, approved profile sets, artifact
 * analyses, bed cycles and telemetry — for one (task, printer) pair, and the
 * task × printer compatibility matrix built from them. Nothing is invented:
 * unknowns stay null so the domain downgrades honestly to `review`.
 */
export class EvidenceResolver {
  constructor(private readonly ctx: SchedulerContext) {}

  /** The task × printer compatibility grid for every schedulable open-queue task. */
  compatibilityMatrix(): CompatibilityMatrix {
    const printers = this.ctx.listPrinters();
    const tasks = this.schedulableTasks();
    const repos = this.ctx.store.repositories;
    const open = repos.manualOperations.listOpen();
    // Reading the operations endpoint refreshes readiness. This projection
    // needs only the persisted rows, including failed operations.
    const latest = new Map([...new Set([...printers.map((p) => p.id), ...open.map((op) => op.printerId)])]
      .map((id) => [id, repos.bedCycles.latestByPrinter(id)] as const));
    const previous = new Set<string>();
    const linked = new Set(open.filter((op) => op.bedCycleId).map((op) => op.printerId));
    for (const printerId of linked) {
      const bed = latest.get(printerId);
      let id = bed?.metadata.supersedes;
      while (typeof id === "string" && !previous.has(id)) {
        const prev = repos.bedCycles.getById(id);
        if (!prev || prev.printerId !== bed?.printerId) break;
        previous.add(id);
        id = prev.metadata.supersedes;
      }
    }
    return {
      printers: printers.map(({ id, name, online, jobsSupported, buildVolume, buildVolumeSource, protocol }) => {
        const last = latest.get(id);
        return { id, name, online, jobsSupported: jobsSupported !== false, buildVolume, buildVolumeSource, protocol,
          lastCycle: last ? { state: last.state, updatedAt: last.updatedAt } : null };
      }),
      operations: open.map(({ id, printerId, type, state, createdAt, blocking, bedCycleId, reason }) => ({
        id, printerId, type, state, createdAt, blocking, bedCycleId, reason,
        label: OPERATION_LABELS[type],
        cycle: !bedCycleId ? "none" : latest.get(printerId)?.id === bedCycleId ? "current"
          : previous.has(bedCycleId) ? "previous" : "unknown"
      })),
      rows: tasks.map((task) => ({
        taskId: task.id,
        title: task.title,
        results: printers.map((printer) => {
          const resolved = this.resolveEvidence(task, printer);
          return {
            ...this.evaluate(task, printer, resolved),
            profileVolume: resolved.profileVolume,
            volumeFromSlice: resolved.volumeFromSlice
          };
        })
      }))
    };
  }

  evaluate(task: PrintTask, printer: SchedulerPrinterRef, resolved = this.resolveEvidence(task, printer)): CompatibilityResult {
    const { taskInput, evidence, buildVolume } = resolved;
    return evaluateCompatibility(
      taskInput,
      this.printerInputFor(printer, buildVolume),
      evidence,
      this.ctx.compatibilityConfig
    );
  }

  /** The printer half of the preflight input; shared with the dispatch-eligibility path. */
  printerInputFor(
    printer: SchedulerPrinterRef,
    buildVolume: Dimensions | null
  ): CompatibilityPrinterInput {
    return {
      id: printer.id,
      name: printer.name,
      model: printer.model,
      protocol: printer.protocol,
      material: printer.material,
      supportedMaterials: printer.supportedMaterials ?? [],
      nozzleMm: printer.nozzleMm,
      // Already resolved (config field > ready-slice machine bed > approved profile
      // bed); null only when no source knows it → an honest `review`.
      buildVolume,
      online: printer.online,
      status: printer.status,
      remoteStartSupported: printer.remoteStartSupported,
      jobsSupported: printer.jobsSupported,
      ams: printer.ams,
      faults: printer.faults,
      mediaPresent: printer.mediaPresent
    };
  }

  /**
   * Assembles the compatibility inputs for one (task, printer) from the live
   * model: the ready slice variant targeting this printer (if any), its profile
   * set, and the source analysis. Nothing is invented — unknowns stay null.
   */
  resolveEvidence(task: PrintTask, printer: SchedulerPrinterRef): ResolvedEvidence {
    const repos = this.ctx.store.repositories;
    const artifact = task.artifactId ? repos.artifacts.getById(task.artifactId) : null;
    // "Needs slicing" means there is source geometry the farm must turn into
    // printer-specific G-code. A task with no registered artifact that names a
    // file already sitting on the printer (the legacy/manual flow) has no bytes
    // to slice — treating it as un-sliced work would block every attended start
    // on a slice that can never exist. Its honesty is enforced elsewhere: with no
    // analysis it can never pass dispatch preflight, so it stays night-ineligible.
    // Source/output analysis for dimensions/nozzle/material when there is no slice.
    const analysis = artifact ? repos.artifactAnalyses.latestForArtifact(artifact.id) : null;
    // The analysed CONTENT decides, not the extension. `Artifact.kind` is derived
    // from the file name at ingest (`.3mf` → `model`), which is right for a plain
    // 3MF and wrong for a sliced `.gcode.3mf`: that one is a finished plate
    // package, and calling it un-sliced source demanded a slice variant that
    // cannot exist for it — every such upload was refused with «нет готового
    // слайса под этот принтер», for a file that needed no slicing at all.
    const fileInfo = taskFileInfo(task, artifact, analysis);
    const needsSlicing = fileInfo.kind === "model";

    const variant = this.executableVariantFor(task, printer);
    const profileSet = variant ? repos.profileSets.getById(variant.profileSetId) : null;
    // Was this slice cut at the scale the source model is confirmed at NOW? A
    // G-code's millimetres are only as true as the unit the STL was sliced in.
    const sliceScale = variant ? this.sliceScaleOf(variant) : null;
    const machineFields = profileSet ? this.machineFieldsOf(profileSet) : null;
    const filamentFields = profileSet ? this.filamentFieldsOf(profileSet) : null;
    // A ready slice's own dimensions win (the slicer worked in mm on this exact
    // machine); otherwise the source analysis, whose unit may be unproven — in
    // which case an operator's scale confirmation for THESE bytes is what makes
    // the numbers millimetres (and nothing else may).
    const modelScale = artifact ? readModelScale(artifact) : null;
    // A multi-plate package has no size of its own — the union spans prints that
    // will never share a bed. Once an operator has chosen a plate, THAT plate's
    // box is the size every check downstream uses; before then there is none, and
    // the union is never resurrected as a stand-in.
    const plate = artifact ? selectedPlate(artifact, analysis) : null;
    const readDimensions =
      readSliceDims(variant?.dimensions ?? null) ??
      readAnalysisDims(analysis?.data ?? null, modelScale, plate);
    const dimensions = readDimensions?.dimensions ?? null;
    const requiredNozzleMm =
      machineFields?.nozzleDiameterMm ?? analysis?.nozzleDiameterMm ?? null;
    const material =
      task.material ?? filamentFields?.filamentType ?? analysis?.material ?? null;
    const gcodeFlavor = machineFields?.gcodeFlavor ?? null;
    const toolCount = readToolCount(analysis);

    // Build volume, in priority order: the explicit config field, then the ready
    // slice's own machine bed, then the approved machine profile bound to this
    // printer. The bed is a real, stored value — never invented — so a plain G-code
    // task no longer stalls on "рабочая область неизвестна".
    const sliceBed = bedDimsOf(machineFields);
    const profileBed = this.printerProfileBuildVolume(printer.id);
    const configBed = printer.buildVolume;
    const profileDerived = sliceBed ?? profileBed;
    const buildVolume = configBed ?? profileDerived;
    const buildVolumeConflict =
      configBed !== null && profileDerived !== null && dimsDiffer(configBed, profileDerived);

    const bed = repos.bedCycles.findOpenByPrinter(printer.id);
    const latestBed = bed ?? repos.bedCycles.latestByPrinter(printer.id);

    const taskInput: CompatibilityTaskInput = {
      id: task.id,
      title: task.title,
      material,
      pinnedPrinterId: task.pinnedPrinterId,
      dimensions,
      // No dimensions at all is already reported as `dimensions_unknown`; the
      // scale flag only matters when there ARE numbers, so it defaults to true.
      // A slice cut from an unconfirmed STL is not proven millimetres just
      // because G-code is (HIGH-07): its provenance decides.
      dimensionsScaleKnown:
        (readDimensions?.scaleKnown ?? true) && (sliceScale === null || sliceScale.known || sliceScale.mismatch),
      placement: readPlacement(analysis),
      requiredNozzleMm,
      gcodeFlavor,
      // The analyzer HAS been counting tool selects all along — `toolCount`, with
      // Bambu's pseudo-tools (T255 park, T1000 AMS unload) already filtered out.
      // It simply had no consumer: `amsRequired` was hard-coded `null`, so the
      // whole AMS branch of compatibility was dormant and a three-colour model
      // passed every check on a machine that would print it in one filament.
      //
      // A count is only evidence when there is one: no analysis, or an analysis
      // that did not report a count, stays `null` = unknown rather than becoming
      // a fabricated `false`.
      toolCount,
      amsRequired: toolCount === null ? null : toolCount > 1,
      missingFile: fileInfo.kind === "missing",
      needsSlicing
    };

    const evidence: CompatibilityEvidence = {
      readySliceVariant: variant !== null,
      profileSetApproved: profileSet ? profileSet.approved : null,
      profileSetBlocked: profileSet ? profileSet.validation === "blocked" : false,
      runtimeAvailable: this.ctx.config.runtimeAvailable,
      bedCycle: bedStateFor(printer, latestBed),
      heldByUnstartedRun: this.heldByUnstartedRun(printer.id),
      buildVolumeConflict,
      telemetryAgeMs: printer.telemetryAgeMs,
      maintenanceBlockers: this.maintenanceBlockersFor(printer),
      // Nothing in this system decides a filament→tool slot mapping yet, so the
      // honest answer is "none decided" and the compatibility gate refuses the
      // automatic multi-material start. This is the field a future mapping
      // resolver fills — the refusal is not a placeholder for it, it is the
      // correct answer until one exists.
      amsSlotMapping: null,
      sliceScaleMismatch: sliceScale?.mismatch ? sliceScale.reason : null,
      sliceEtaS: variant?.orcaEtaS ?? null,
      gcodeEtaS: analysis?.estimatedDurationS ?? null
    };

    return {
      taskInput,
      file: fileInfo.path,
      evidence,
      buildVolume,
      profileVolume: profileDerived,
      volumeFromSlice: sliceBed !== null,
      artifact,
      analysis,
      variant,
      bedCycle: bed
    };
  }

  /**
   * The interventions that put this printer **out of service** — as opposed to
   * merely busy for a known stretch.
   *
   * `maintenanceBlockers` was hard-coded `[]`, so the maintenance branch of
   * compatibility was unreachable. The obvious repair — feed it every open
   * blocking operation — is wrong, and the planner's own tests say why: a
   * 20-minute nozzle change is not a reason to declare the machine incompatible
   * with the job, it is a reason to start the job twenty minutes later, and the
   * release projection already models exactly that (operator cursor, windows,
   * segments). Blocking every such printer at the *capability* layer would throw
   * that away and leave the work unplaced.
   *
   * What the release projection genuinely cannot model is an operation that has
   * already been **attempted and failed**. It stays blocking on purpose — "nozzle
   * still clogged" — but its estimated duration no longer means anything: there
   * is no basis for saying the next attempt ends at a known time, and computing
   * one produces a plan built on a repair nobody has made. That is the sustained
   * out-of-service state, it has a real source, and it is what this reports.
   *
   * Deliberately NOT sourced from an inventory "disabled" flag: disabling a
   * printer means "do not use this machine at all" and also hides its telemetry
   * and camera, which is a different statement about a different situation.
   */
  private maintenanceBlockersFor(printer: SchedulerPrinterRef): string[] {
    return this.ctx.store.repositories.manualOperations
      .listByPrinter(printer.id, OPEN_OPERATION_STATES)
      .filter((op) => op.blocking && op.state === "FAILED")
      .map(
        (op) =>
          `${OPERATION_LABELS[op.type]} не выполнена${op.note ? `: ${op.note}` : ""} — ` +
          "повторите операцию и подтвердите её"
      );
  }

  /**
   * Whether a dispatched-but-never-observed run is holding this printer.
   *
   * Read from the same authoritative `findActiveByPrinter` query the dispatch
   * path uses, so the matrix, the launch preview and the gate cannot disagree
   * about it. `startedAt === null` is the discriminator: a run that was once
   * seen printing is a real occupancy even if its ending is now in doubt, while
   * one that never reported a start is an unresolved *attempt*.
   */
  private heldByUnstartedRun(printerId: string): boolean {
    const run = this.ctx.store.repositories.printRuns.findActiveByPrinter(printerId);
    if (!run) return false;
    return (run.state === "PENDING" || run.state === "UNKNOWN") && run.startedAt === null;
  }

  /** The build volume from the approved machine profile bound to this printer id, or null. */
  private printerProfileBuildVolume(printerId: string): Dimensions | null {
    const set = this.approvedMachineSetFor(printerId);
    return set ? bedDimsOf(this.machineFieldsOf(set)) : null;
  }

  /** The most recently approved, non-blocked profile set bound to this exact printer id. */
  private approvedMachineSetFor(printerId: string): ProfileSet | null {
    const sets = this.ctx.store.repositories.profileSets
      .list()
      .filter((s) => s.printerId === printerId && s.approved && s.validation !== "blocked");
    // `list()` is newest-first by created_at; prefer the most recent approval.
    sets.sort((a, b) => (b.approvedAt ?? b.updatedAt).localeCompare(a.approvedAt ?? a.updatedAt));
    return sets[0] ?? null;
  }

  /**
   * **The slice whose output the dispatch would send — and only that one.**
   *
   * A task bound to a slice (`task.sliceVariantId`, set by promotion) is judged
   * by exactly that variant: its profile set, ETA, box and scale. This used to
   * pick "the newest ready variant for this printer", so after a second slice
   * the preview, the planner and the eligibility check evaluated a file nobody
   * was going to send while the dispatch sent the promoted one (HIGH-08). A
   * bound variant that is no longer ready yields no slice at all — never a
   * stand-in. Only an UNbound task (a draft whose slices are still being
   * compared) falls back to the best ready variant for this printer.
   */
  private executableVariantFor(task: PrintTask, printer: SchedulerPrinterRef): SliceVariant | null {
    if (task.sliceVariantId) {
      const bound = this.ctx.store.repositories.sliceVariants.getById(task.sliceVariantId);
      return bound && bound.state === "ready" && bound.outputArtifactId !== null ? bound : null;
    }
    return this.readyVariantFor(task.id, printer);
  }

  /** The slice's scale provenance against its source model as it stands now. */
  private sliceScaleOf(variant: SliceVariant): SliceScaleStatus {
    const repos = this.ctx.store.repositories;
    const source = repos.artifacts.getById(variant.sourceArtifactId);
    if (!source) {
      return { known: false, mismatch: false, reason: "исходная модель недоступна — масштаб нарезки нельзя проверить" };
    }
    const sourceAnalysis = repos.artifactAnalyses.latestForArtifact(source.id);
    const geometry = readSourceGeometry(sourceAnalysis);
    const current = resolveSliceScale(geometry.fileDeclaresUnit, readModelScale(source));
    const pinned = readPinnedSliceScale(variant);
    let legacyBoxMatches: boolean | null = null;
    if (!pinned && Math.abs(current.factor - 1) > 1e-9 && geometry.sizeRaw && geometry.plateCount <= 1) {
      const produced = readSliceDims(variant.dimensions)?.dimensions ?? null;
      const expected = {
        x: geometry.sizeRaw.x * current.factor,
        y: geometry.sizeRaw.y * current.factor,
        z: geometry.sizeRaw.z * current.factor
      };
      legacyBoxMatches = produced ? verifySlicedScale(expected, produced).ok : null;
    }
    return evaluateSliceScale({ pinned, current, legacyBoxMatches });
  }

  /**
   * A ready SliceVariant for this task that this printer may actually run: a
   * printer-specific variant wins; otherwise a *class-scoped* variant matches only
   * when its class equals this printer's class. A class-less printer never matches a
   * null-target variant — a slice is never treated as "fits any printer"
   * (fail-closed; the audit's "любой вариант с targetPrinterId === null подходит
   * любому принтеру" hole).
   */
  private readyVariantFor(taskId: string, printer: SchedulerPrinterRef): SliceVariant | null {
    const variants = this.ctx.store.repositories.sliceVariants
      .listByTask(taskId)
      .filter((v) => v.state === "ready" && v.outputArtifactId !== null);
    const printerClass = normalizeClass(printer.printerClass);
    return (
      variants.find((v) => v.targetPrinterId === printer.id) ??
      (printerClass
        ? variants.find(
            (v) => v.targetPrinterId === null && normalizeClass(v.targetPrinterClass) === printerClass
          )
        : undefined) ??
      null
    );
  }

  /**
   * The task's *printer-agnostic* required nozzle Ø (mm), from its artifact
   * analysis; null when unknown. The compatibility matrix resolves nozzle per
   * (task, printer) — including a printer-specific slice's machine profile — and
   * blocks a mismatch there; the planner only needs the task's own requirement so
   * its "nozzle swap" penalty and warning have a real value to compare against
   * (they were dead while this was hard-coded null).
   */
  taskRequiredNozzleMm(task: PrintTask): number | null {
    if (!task.artifactId) return null;
    const analysis = this.ctx.store.repositories.artifactAnalyses.latestForArtifact(task.artifactId);
    const nozzle = analysis?.nozzleDiameterMm ?? null;
    return nozzle !== null && Number.isFinite(nozzle) && nozzle > 0 ? nozzle : null;
  }

  private machineFieldsOf(set: ProfileSet): ReturnType<typeof readMachine> | null {
    const rev = this.ctx.store.repositories.profileRevisions.getById(set.machineRevisionId);
    return rev ? readMachine(settingsOf(rev)) : null;
  }

  private filamentFieldsOf(set: ProfileSet): ReturnType<typeof readFilament> | null {
    const rev = this.ctx.store.repositories.profileRevisions.getById(set.filamentRevisionId);
    return rev ? readFilament(settingsOf(rev)) : null;
  }

  /**
   * Open-queue tasks eligible for planning, in queue order: a `WAITING` entry whose
   * task is still awaiting placement (`QUEUED`/`PLANNED`). An `ASSIGNED` task already
   * holds a printer/bed (via `PrintQueueService.assignTask`) and must not be
   * planned onto a second one; a `NEEDS_REVIEW` task is parked for a human. Neither
   * is schedulable, so both are excluded here (the one place planning, the matrix,
   * and the night gate read).
   */
  schedulableTasks(): PrintTask[] {
    const repos = this.ctx.store.repositories;
    const tasks: PrintTask[] = [];
    for (const entry of repos.queue.listOpen()) {
      if (entry.state !== "WAITING") continue;
      const task = repos.tasks.getById(entry.taskId);
      if (!task) continue;
      if (task.state === "QUEUED" || task.state === "PLANNED") {
        tasks.push(task);
      }
    }
    return tasks;
  }
}

// ── Free helpers ────────────────────────────────────────────────────────────────

/**
 * The bed occupancy to reason with — the farm's one rule
 * ({@link resolveBedOccupancy}), fed with the newest tracked cycle.
 *
 * There used to be a sixth rule here: an online, fresh, `idle` printer with no
 * open cycle read `CLEAR`. That is the inference the bed model exists to forbid —
 * `idle` is the state of the printer's *program*, and a printer that has just
 * finished a part, or printed one started from its own screen, reports exactly
 * that while the part stands on the plate. A bed is now `CLEAR` only when a
 * recorded clearance says so.
 */
export function bedStateFor(
  printer: Pick<SchedulerPrinterRef, "status" | "online" | "activeRunState">,
  latestCycle: Pick<BedCycle, "state"> | null
): BedCycleState {
  return resolveBedOccupancy({
    latestCycle,
    liveStatus: printer.status ?? null,
    online: printer.online,
    activeRunState: printer.activeRunState ?? null
  }).state;
}

/**
 * Whether a canonical run in this state holds the printer — i.e. it is one of the
 * domain's authoritative {@link ACTIVE_RUN_STATES}. Uses the constant (not a local
 * literal list) so the scheduler's "is this printer free?" rule can never drift from
 * the infra `findActive*` queries or the migration-008 unique index.
 */
export function heldByActiveRun(state: PrintRunState | null | undefined): boolean {
  return state != null && ACTIVE_RUN_STATES.includes(state);
}

/** The `{x,y,z}` build volume from parsed machine fields, or null when any axis is unknown. */
function bedDimsOf(machine: ReturnType<typeof readMachine> | null): Dimensions | null {
  if (
    machine &&
    machine.bedWidthMm !== null &&
    machine.bedDepthMm !== null &&
    machine.bedHeightMm !== null
  ) {
    return { x: machine.bedWidthMm, y: machine.bedDepthMm, z: machine.bedHeightMm };
  }
  return null;
}

/** Normalises a printer/variant class label for case/space-insensitive comparison. */
function normalizeClass(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

/** True when two build volumes differ on any axis by more than a rounding tolerance. */
function dimsDiffer(a: Dimensions, b: Dimensions): boolean {
  const eps = 0.5; // mm — profiles/config round bed sizes; ignore sub-mm noise
  return Math.abs(a.x - b.x) > eps || Math.abs(a.y - b.y) > eps || Math.abs(a.z - b.z) > eps;
}

/**
 * A bounding box read out of a slice/analysis metadata blob, together with
 * whether its unit is *proven* to be millimetres.
 *
 * There are three producers of such a blob and they are NOT interchangeable:
 *
 *   - a **slice variant** — the box of the sliced G-code, produced by the slicer
 *     in machine coordinates → millimetres, scale known;
 *   - a **current analysis** — carries the normalized `geometry` payload, which
 *     already states `sizeMm` (converted from the file's declared unit) and
 *     `scaleKnown` explicitly. This is read verbatim: no unit logic is repeated
 *     here, so the analyzer and the scheduler can never disagree about a size;
 *   - a **legacy analysis** (analyzer < 1.1.0) — only the old `bbox` + `units`
 *     pair. Still readable, converted the same way, so an old row degrades to an
 *     honest verdict instead of an error. Dispatch separately refuses it as
 *     `ANALYZER_OUTDATED` until it is re-analysed.
 *
 * Everything is fail-closed: a box with a non-finite or non-positive axis, a
 * multi-plate package with no plate chosen, and an unconvertible unit all yield
 * either `null` (size unknown) or `scaleKnown: false` — never a plausible-looking
 * number the planner would compare against a build volume.
 */
interface ReadDimensions {
  dimensions: Dimensions;
  scaleKnown: boolean;
}

/**
 * Dimensions from a slice variant's stored box. The slicer worked in millimetres
 * on this exact machine, so its numbers need no unit resolution.
 */
function readSliceDims(meta: Metadata | null): ReadDimensions | null {
  if (!meta) return null;
  const dimensions = readLegacyBox(meta as Record<string, unknown>);
  return dimensions ? { dimensions, scaleKnown: true } : null;
}

/**
 * Dimensions from an artifact analysis, honouring the operator's scale
 * confirmation when the file itself could not prove its unit.
 */
function readAnalysisDims(
  meta: Metadata | null,
  scale: ResolvedModelScale | null,
  plate: PlateView | null
): ReadDimensions | null {
  if (!meta) return null;
  const record = meta as Record<string, unknown>;
  const geometry = record.geometry;
  if (geometry && typeof geometry === "object" && !Array.isArray(geometry)) {
    return fromGeometry(geometry as Record<string, unknown>, scale, plate);
  }
  return fromLegacy(record, scale);
}

/** The normalized `geometry` payload (analyzer ≥ 1.1.0) — the authoritative shape. */
function fromGeometry(
  geometry: Record<string, unknown>,
  scale: ResolvedModelScale | null,
  plate: PlateView | null
): ReadDimensions | null {
  // A package holding several plates describes several prints; a box spanning
  // them is the size of nothing that will ever be printed. A *chosen* plate is
  // the exception and the whole point of choosing: its own box is a real print's
  // size, read the same way — proven millimetres, or raw numbers an operator's
  // scale confirmation makes millimetres.
  if (geometry.multiPlate === true) {
    if (!plate) return null;
    if (geometry.scaleKnown === true) {
      const mm = positiveTriple(plate.sizeMm);
      return mm ? { dimensions: mm, scaleKnown: true } : null;
    }
    const raw = positiveTriple(plate.sizeRaw);
    return raw ? applyConfirmedScale(raw, scale) : null;
  }

  if (geometry.scaleKnown === true) {
    // The analyzer proved the unit, so its millimetre box is the only answer
    // there is. A missing or degenerate one means the geometry is unusable —
    // falling back to the raw numbers here would quietly resurrect a box the
    // analyzer had already refused.
    const mm = positiveTriple(geometry.sizeMm);
    return mm ? { dimensions: mm, scaleKnown: true } : null;
  }

  // Unproven unit: the raw numbers stand only if an operator said what they mean.
  const raw = positiveTriple(geometry.sizeRaw);
  if (!raw) return null;
  return applyConfirmedScale(raw, scale);
}

/** The pre-1.1.0 `bbox` + `units` pair, converted the way the analyzer would now. */
function fromLegacy(
  record: Record<string, unknown>,
  scale: ResolvedModelScale | null
): ReadDimensions | null {
  const raw = readLegacyBox(record);
  if (!raw) return null;

  const declared = record.units;
  // No `units` key at all: a pre-analysis/slicer blob whose numbers are mm.
  if (typeof declared !== "string" || declared.trim() === "") {
    return { dimensions: raw, scaleKnown: true };
  }
  const resolved = resolveUnits(declared);
  if (resolved.mmPerUnit === null) {
    // An undeclared or unconvertible unit is not one we may guess at — but the
    // operator may have confirmed it.
    return applyConfirmedScale(raw, scale);
  }
  return { dimensions: scaled(raw, resolved.mmPerUnit), scaleKnown: true };
}

/**
 * Applies an operator scale confirmation to unproven numbers. A confirmation
 * that no longer matches the artifact's bytes is ignored — the size goes back to
 * unproven rather than silently carrying over to a different file.
 */
function applyConfirmedScale(raw: Dimensions, scale: ResolvedModelScale | null): ReadDimensions {
  if (!scale || scale.stale) return { dimensions: raw, scaleKnown: false };
  return { dimensions: scaled(raw, scale.mmPerUnit), scaleKnown: true };
}

function scaled(d: Dimensions, factor: number): Dimensions {
  return { x: d.x * factor, y: d.y * factor, z: d.z * factor };
}

/** The `{x,y,z}` extent, from any of the shapes the legacy analyzers/slicer produce. */
function readLegacyBox(record: Record<string, unknown>): Dimensions | null {
  // `bbox: { min, max, size }` — what every built-in analyzer emits.
  const bbox = record.bbox;
  if (bbox && typeof bbox === "object" && !Array.isArray(bbox)) {
    const b = bbox as Record<string, unknown>;
    const fromSize = positiveTriple(b.size);
    if (fromSize) return fromSize;
    const min = tripleOf(b.min);
    const max = tripleOf(b.max);
    if (min && max) {
      return positive({ x: max.x - min.x, y: max.y - min.y, z: max.z - min.z });
    }
  }
  // Bare `size` / `bbox` arrays and a `{x,y,z}` object (slice-variant shapes).
  return positiveTriple(record.size) ?? positiveTriple(record.bbox) ?? positiveTriple(record.dimensions);
}

/** A `[x,y,z]` array or `{x,y,z}` object of finite numbers, else null. */
function tripleOf(value: unknown): Dimensions | null {
  if (Array.isArray(value) && value.length >= 3) {
    const [x, y, z] = value;
    if (isFiniteNumber(x) && isFiniteNumber(y) && isFiniteNumber(z)) return { x, y, z };
    return null;
  }
  if (value && typeof value === "object") {
    const d = value as Record<string, unknown>;
    if (isFiniteNumber(d.x) && isFiniteNumber(d.y) && isFiniteNumber(d.z)) {
      return { x: d.x, y: d.y, z: d.z };
    }
  }
  return null;
}

/** The same, but a zero/negative extent on any axis is not a size — it is corruption. */
function positiveTriple(value: unknown): Dimensions | null {
  const triple = tripleOf(value);
  return triple ? positive(triple) : null;
}

function positive(d: Dimensions): Dimensions | null {
  return d.x > 0 && d.y > 0 && d.z > 0 ? d : null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * How many physical tools the analysed file uses, or null when the analysis
 * cannot say.
 *
 * Only a *completed* analysis counts. A pending, running or failed one has no
 * opinion, and reading its absent count as "one tool" would turn "we have not
 * looked" into "this is a single-material job" — exactly the direction the
 * fail-closed rule forbids.
 */
function readToolCount(analysis: ArtifactAnalysis | null): number | null {
  if (!analysis || analysis.state !== "ready") return null;
  const raw = analysis.data.toolCount;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) return null;
  return Math.floor(raw);
}

/**
 * Where a sliced file places the printed body on the bed, in millimetres — or
 * null when the file does not answer that question.
 *
 * Three conditions, all necessary:
 *
 *  - **The file must be G-code.** A model carries no bed position; the slicer
 *    chooses one. Reading a model's own coordinates as a bed placement would
 *    refuse every STL that happens to be modelled away from the origin.
 *  - **The analyzer must have measured the OBJECT.** `bboxBasis` says what the
 *    box is: `object` means the slicer's own "this is the model" markers, which
 *    is a statement about the part. `extrusion` and `toolpath` include the
 *    machine's purge and parking moves, which Bambu deliberately draws off the
 *    front edge — blocking on those would refuse correct files for doing the
 *    right thing.
 *  - **The numbers must be proven millimetres**, which for G-code they are: it
 *    is machine coordinates by definition.
 *
 * Anything else is null, and the placement rule simply does not fire. The size
 * check, the declared-target check and the review verdict all still apply.
 */
function readPlacement(
  analysis: ArtifactAnalysis | null
): { min: Dimensions; max: Dimensions } | null {
  if (!analysis || analysis.state !== "ready" || analysis.detectedFormat !== "gcode") return null;
  if (analysis.data.bboxBasis !== "object") return null;
  const bbox = analysis.data.bbox;
  if (!bbox || typeof bbox !== "object" || Array.isArray(bbox)) return null;
  const record = bbox as Record<string, unknown>;
  const min = tripleOf(record.min);
  const max = tripleOf(record.max);
  return min && max ? { min, max } : null;
}
