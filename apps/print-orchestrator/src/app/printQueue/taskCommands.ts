import { JobError, NotFoundError, ValidationError, VersionConflictError } from "../../core/errors";
import { newId, ID_PREFIX } from "../../domain/print/ids";
import { assertTransition, PRINT_TASK_TRANSITIONS } from "../../domain/print/states";
import type {
  Artifact,
  DayNightPreference,
  Metadata,
  PrintTask,
  QueueEntry
} from "../../domain/print/types";
import type { PrintTaskState } from "../../domain/print/types";
import { PREPARABLE_TASK_STATES } from "../../domain/print/draftTask";
import { readModelScale, resolveSliceScale } from "../../domain/print/modelScale";
import { evaluateSliceScale, readPinnedSliceScale } from "../../domain/slicing/sliceScaleProvenance";
import { matchesSlicePlate, resolvePlateForSlice } from "../slicing/slicePlate";
import { readSourceGeometry } from "../slicing/sourceGeometry";
import { evaluateSliceOutput } from "../../domain/slicing/outputGate";
import {
  buildDeviceFileName,
  isGeneratedDeviceFileName,
  normalizeStartablePath
} from "../../infra/printers/files";
import { isTaskTerminal, type PrintQueueContext } from "./context";
import type { QueueQueries, TaskDetail } from "./queueQueries";

/** Task states from which a finished slice may be handed off into the queue. */
const PROMOTABLE_TASK_STATES: ReadonlySet<PrintTaskState> = new Set(PREPARABLE_TASK_STATES);

/** Allowed operator priority band. Beyond this a single job would dominate/break the score. */
const PRIORITY_MIN = -10;
const PRIORITY_MAX = 100;

/** Operator input for a new task; only `title` is required. */
export interface CreateTaskInput {
  title: string;
  /** Target printer hint (name or id); absent → task parks in NEEDS_REVIEW. */
  printer?: string;
  material?: string;
  /** On-printer G-code file name; recorded as an Artifact and projection `file`. */
  file?: string;
  night?: boolean;
  priority?: number;
  /** Presentation-only fields the legacy queue rendered; kept in task metadata. */
  eta?: string;
  at?: string;
}

/**
 * Operator input for the manual scheduler queue. Unlike {@link CreateTaskInput}
 * (the legacy-style quick add that parks printer-less tasks in review), a
 * manually-scheduled task always enters the queue `WAITING` — the planner is what
 * assigns a printer — and carries the scheduling intent the heuristic reads.
 */
export interface ManualTaskInput {
  title: string;
  /** An existing artifact (e.g. an uploaded/sliced model) to attach; must exist. */
  artifactId?: string | null;
  material?: string | null;
  priority?: number;
  notBefore?: string | null;
  deadline?: string | null;
  dayNightPreference?: DayNightPreference;
  /** Hard-pin to a printer id up front (optional). */
  pinnedPrinterId?: string | null;
  unattendedAllowed?: boolean;
  night?: boolean;
}

/** A partial update of a task's scheduling parameters (all fields optional). */
export interface TaskSchedulingPatch {
  /** Omitted keeps the pin. Null removes only the binding, not the printer hint. */
  pinnedPrinterId?: string | null;
  priority?: number;
  notBefore?: string | null;
  deadline?: string | null;
  dayNightPreference?: DayNightPreference;
  unattendedAllowed?: boolean;
  night?: boolean;
  material?: string | null;
  /** Optimistic guard: when set, the update fails if the task version moved. */
  expectedVersion?: number;
}

/**
 * Task-lifecycle commands: authoring (create/add), the slice→print handoff
 * (promote), parking/releasing/cancelling, scheduling parameters and printer
 * pins. Every mutation is transactional, transition-checked and audited via
 * the shared {@link PrintQueueContext}.
 */
export class TaskCommands {
  constructor(
    private readonly ctx: PrintQueueContext,
    private readonly queries: QueueQueries
  ) {}

  private get store() {
    return this.ctx.store;
  }

  /**
   * Creates a task (and, when a file is given, its artifact) and enqueues it.
   * With a target printer the task starts `QUEUED` (entry `WAITING`); without
   * one it parks in `NEEDS_REVIEW` (entry `HELD`) so it never blocks the queue —
   * the same rule the legacy queue used, now expressed in the state machine.
   */
  createTask(input: CreateTaskInput, actor?: string): TaskDetail {
    const title = input.title?.trim();
    if (!title) throw new ValidationError("Поле «title» обязательно");

    const printer = input.printer?.trim() || null;
    if (printer) this.ctx.assertJobTarget(printer, true);
    const file = input.file?.trim() || null;
    const runnable = printer !== null;
    const iso = this.ctx.nowIso();

    return this.store.transaction(() => {
      const repos = this.store.repositories;

      let artifactId: string | null = null;
      if (file) {
        const artifact: Artifact = {
          id: newId(ID_PREFIX.artifact),
          kind: "gcode",
          name: file,
          source: file,
          sizeBytes: null,
          sha256: null,
          createdAt: iso,
          updatedAt: iso,
          version: 1,
          legacyRef: null,
          metadata: {}
        };
        repos.artifacts.insert(artifact);
        artifactId = artifact.id;
        this.ctx.recordAudit({ entityType: "artifact", entityId: artifact.id, action: "created", actor });
      }

      const metadata: Metadata = {};
      if (input.eta?.trim()) metadata.eta = input.eta.trim();
      if (input.at?.trim()) metadata.at = input.at.trim();
      if (file) metadata.file = file;

      const task: PrintTask = {
        id: newId(ID_PREFIX.printTask),
        artifactId,
        sliceVariantId: null,
        sourceArtifactId: null,
        onDeviceFile: file,
        title,
        material: input.material?.trim() || null,
        targetPrinter: printer,
        priority: normalizePriority(input.priority, 0),
        state: runnable ? "QUEUED" : "NEEDS_REVIEW",
        reason: runnable ? null : "не задан принтер",
        ...timePreference(input.night === true ? "night" : "any"),
        notBefore: null,
        deadline: null,
        pinnedPrinterId: null,
        unattendedAllowed: false,
        createdAt: iso,
        updatedAt: iso,
        version: 1,
        legacyRef: null,
        metadata
      };
      repos.tasks.insert(task);
      this.ctx.recordAudit({
        entityType: "print_task",
        entityId: task.id,
        action: "created",
        to: task.state,
        actor
      });

      const entry: QueueEntry = {
        id: newId(ID_PREFIX.queueEntry),
        taskId: task.id,
        position: this.ctx.nextPosition(),
        state: runnable ? "WAITING" : "HELD",
        enqueuedAt: iso,
        updatedAt: iso,
        version: 1
      };
      repos.queue.insert(entry);
      this.ctx.recordAudit({
        entityType: "queue_entry",
        entityId: entry.id,
        action: "enqueued",
        to: entry.state,
        actor
      });

      return this.queries.getTaskDetail(task.id);
    });
  }

  /**
   * Parks a task for the operator: task → `NEEDS_REVIEW`, its queue entry → `HELD`,
   * so it stops being eligible to run without being removed. The successor to the
   * legacy "move to review".
   */
  holdTask(id: string, reason?: string, actor?: string): PrintTask {
    return this.store.transaction(() => {
      const task = this.queries.getTask(id);
      const trimmed = reason?.trim();
      const updated = this.ctx.transitionTask(
        task,
        "NEEDS_REVIEW",
        { reason: trimmed || task.reason || "отложено оператором на проверку" },
        "held",
        actor
      );
      this.ctx.holdEntryFor(id, actor);
      this.ctx.invalidatePlacementsFor(id, "задание отложено на проверку", actor);
      return updated;
    });
  }

  /**
   * Returns a parked/failed task to the runnable queue: → `QUEUED`, entry → `WAITING`.
   *
   * Refuses a task whose uploaded file has since been deleted. `FAILED → QUEUED`
   * is a legal move (a failed print may be retried), but artifact retention
   * counts `FAILED` as history and lets the operator delete its file — and the
   * foreign key then nulls `artifact_id` while `source_artifact_id` (no key)
   * keeps naming the row that is gone. That pair — no executable, but a source
   * binding — happens ONLY that way: every other origin (a manual task, a
   * file-less scheduler entry, the legacy import) leaves `source_artifact_id`
   * null. Reviving such a task put a `QUEUED` row in the queue with nothing to
   * print, and every downstream identity check read "nothing is expected" rather
   * than "this is wrong". Re-upload the file and queue it afresh.
   */
  releaseTask(id: string, actor?: string): PrintTask {
    return this.store.transaction(() => {
      const task = this.queries.getTask(id);
      if (task.artifactId === null && task.sourceArtifactId !== null) {
        throw new JobError(
          `Задание «${task.title}» нельзя вернуть в очередь: его файл удалён — загрузите файл заново`,
          { taskId: task.id, taskState: task.state }
        );
      }
      const retry = task.state === "FAILED";
      const updated = this.ctx.transitionTask(task, "QUEUED", { reason: null }, retry ? "retried" : "released", actor);
      const repos = this.store.repositories;
      const entry = repos.queue.findByTaskId(id);
      if (entry && entry.state === "HELD") {
        this.ctx.transitionEntry(entry, "WAITING", actor);
      } else if (!entry || entry.state === "RELEASED") {
        // A task that went to a printer left the queue: its entry was RELEASED
        // when the run ended. Moving the task alone back to QUEUED (as this did)
        // produced a "queued" task that was in no queue — invisible to the
        // planner, the launch list and the dispatch gate alike (HIGH-16). The
        // retry goes back in, at the tail: it is new work as far as the order of
        // the queue is concerned.
        const iso = this.ctx.nowIso();
        const position = this.ctx.nextPosition();
        if (entry) {
          const reopened = this.ctx.transitionEntry(entry, "WAITING", actor);
          repos.queue.update({ ...reopened, position, enqueuedAt: iso, updatedAt: iso });
        } else {
          const created: QueueEntry = {
            id: newId(ID_PREFIX.queueEntry),
            taskId: id,
            position,
            state: "WAITING",
            enqueuedAt: iso,
            updatedAt: iso,
            version: 1
          };
          repos.queue.insert(created);
          this.ctx.recordAudit({ entityType: "queue_entry", entityId: created.id, action: "enqueued", to: "WAITING", actor });
        }
      }
      return updated;
    });
  }

  /**
   * Cancels a task — **logically**, which is only ever safe for work that has no
   * physical side yet. Kept for the callers that want the task back; see
   * {@link cancel} for the outcome-carrying form the API uses.
   */
  cancelTask(id: string, reason?: string, actor?: string): PrintTask {
    return this.cancel(id, reason, actor).task;
  }

  /**
   * **What "отменить задание" may and may not do, by how far the work has got.**
   *
   * Cancelling used to be one transaction regardless of the physical state: the
   * task went `CANCELLED`, its live run was marked `CANCELLED` and its reserved
   * bed went back to `CLEAR` — while the start command was still in flight, or
   * the printer was printing. The dispatch's own finalize then moved that same
   * run to `RUNNING` on a bed the ledger now called free, and when the print
   * ended nothing opened a clearance: the next job started onto the part.
   *
   * There are four different situations, and only the first is a logical cancel:
   *
   *  1. **Nothing physical yet** (queued, planned, a proposal, a draft): the task
   *     is `CANCELLED`, its queue entry released, its proposals withdrawn. No bed
   *     was reserved, so none is touched.
   *  2. **A start that has not been confirmed** (task `DISPATCHING`, run
   *     `PENDING`/`UNKNOWN`): the command may or may not have left. The intent is
   *     recorded on the run and honoured by the dispatch *if it has not sent
   *     yet* (checked under the printer's command lock, right before the send);
   *     once sent, the printer stays held until telemetry or a person resolves
   *     what happened — and the task is then closed instead of re-queued.
   *  3. **A print running on the machine**: refused. Stopping it is a physical
   *     command with its own identity check (`POST /tasks/:id/stop`); the run,
   *     the task and the bed follow from what the printer then reports.
   *  4. **Inconsistent leftovers** (a reservation with no run): withdrawn, and the
   *     bed it held goes to `UNKNOWN` — never `CLEAR` — for a person to confirm.
   */
  cancel(
    id: string,
    reason?: string,
    actor?: string
  ): { task: PrintTask; outcome: "cancelled" | "cancel_requested"; message: string } {
    return this.store.transaction(() => {
      const repos = this.store.repositories;
      const task = this.queries.getTask(id);
      const why = reason?.trim() || null;

      const run = repos.printRuns.findActiveByTask(task.id);
      if (run && (run.state === "RUNNING" || run.state === "PAUSED")) {
        const printer = this.ctx.resolvePrinter(run.printerId);
        throw new JobError(
          `«${task.title}» печатается на «${printer?.name ?? run.printerId}» — отменить задание, не остановив печать, нельзя. ` +
            "Остановите печать на принтере; задание закроется, когда принтер подтвердит остановку.",
          { code: "TASK_PRINTING", taskId: task.id, runId: run.id, printerId: run.printerId }
        );
      }
      if (run && (run.state === "PENDING" || run.state === "UNKNOWN")) {
        if (!run.metadata.cancelRequestedAt) {
          const iso = this.ctx.nowIso();
          repos.printRuns.update({
            ...run,
            updatedAt: iso,
            metadata: {
              ...run.metadata,
              cancelRequestedAt: iso,
              cancelRequestedBy: actor ?? this.ctx.defaultActor,
              ...(why ? { cancelReason: why } : {})
            }
          });
          this.ctx.recordAudit({
            entityType: "print_task",
            entityId: task.id,
            action: "cancel_requested",
            actor,
            detail: { runId: run.id, runState: run.state, printerId: run.printerId, reason: why }
          });
        }
        const printer = this.ctx.resolvePrinter(run.printerId);
        return {
          task: this.queries.getTask(id),
          outcome: "cancel_requested",
          message:
            `Команда запуска на «${printer?.name ?? run.printerId}» уже отправлена или отправляется — ` +
            "если она ещё не ушла, запуск будет отменён; если ушла, принтер останется занятым, пока он не " +
            "подтвердит состояние: остановите печать, если она началась, или отметьте, что она не началась."
        };
      }

      const updated = this.ctx.transitionTask(
        task,
        "CANCELLED",
        { reason: why || task.reason },
        "cancelled",
        actor
      );

      const entry = repos.queue.findByTaskId(id);
      if (entry && entry.state !== "RELEASED") {
        this.ctx.transitionEntry(entry, "RELEASED", actor);
      }

      for (const assignment of repos.assignments.listByTask(id)) {
        if (assignment.state === "RELEASED" || assignment.state === "CANCELLED") continue;
        this.ctx.unwindAssignment(assignment, "CANCELLED", actor);
      }
      return { task: updated, outcome: "cancelled", message: `Задание «${task.title}» отменено` };
    });
  }

  /**
   * Adds a task straight into the manual scheduler queue: task `QUEUED`, entry
   * `WAITING`, with the operator's scheduling intent. No target printer is
   * required — the planner assigns one — so, unlike {@link createTask}, a
   * printer-less task is *not* parked in review. A pin, when given, is recorded as
   * both `pinnedPrinterId` and the `targetPrinter` hint.
   */
  addTask(input: ManualTaskInput, actor?: string): TaskDetail {
    const title = input.title?.trim();
    if (!title) throw new ValidationError("Поле «title» обязательно");
    const iso = this.ctx.nowIso();
    const notBefore = parseIsoOrNull(input.notBefore, "notBefore");
    const deadline = parseIsoOrNull(input.deadline, "deadline");
    assertWindowOrder(notBefore, deadline);
    const priority = normalizePriority(input.priority, 0);
    const pinned = input.pinnedPrinterId?.trim() || null;
    if (pinned) this.ctx.assertJobTarget(pinned);

    return this.store.transaction(() => {
      const repos = this.store.repositories;
      if (input.artifactId) {
        if (!repos.artifacts.getById(input.artifactId)) {
          throw new NotFoundError(`Артефакт «${input.artifactId}»`);
        }
      }

      // One field decides "when". `night: true` is still accepted as a legacy
      // alias for it, but an explicit preference always wins — the two used to be
      // separate columns the operator had to keep in sync by hand, and nothing in
      // the scheduler ever read the enum.
      const preference: DayNightPreference =
        input.dayNightPreference ?? (input.night === true ? "night" : "any");
      const task: PrintTask = {
        id: newId(ID_PREFIX.printTask),
        artifactId: input.artifactId ?? null,
        sliceVariantId: null,
        sourceArtifactId: null,
        onDeviceFile: null,
        title,
        material: input.material?.trim() || null,
        targetPrinter: pinned,
        priority,
        state: "QUEUED",
        reason: null,
        ...timePreference(preference),
        notBefore,
        deadline,
        pinnedPrinterId: pinned,
        unattendedAllowed: input.unattendedAllowed === true,
        createdAt: iso,
        updatedAt: iso,
        version: 1,
        legacyRef: null,
        metadata: {}
      };
      repos.tasks.insert(task);
      this.ctx.recordAudit({
        entityType: "print_task",
        entityId: task.id,
        action: "created",
        to: task.state,
        actor,
        detail: { via: "scheduler" }
      });

      const entry: QueueEntry = {
        id: newId(ID_PREFIX.queueEntry),
        taskId: task.id,
        position: this.ctx.nextPosition(),
        state: "WAITING",
        enqueuedAt: iso,
        updatedAt: iso,
        version: 1
      };
      repos.queue.insert(entry);
      this.ctx.recordAudit({
        entityType: "queue_entry",
        entityId: entry.id,
        action: "enqueued",
        to: entry.state,
        actor
      });

      return this.queries.getTaskDetail(task.id);
    });
  }

  /**
   * The slice → print HANDOFF. Binds a `ready` slice variant's verified output onto
   * its source task so the task becomes an executable print job, then enqueues it.
   *
   * The gap this closes: a finished slice lived only on `SliceVariant.output*`; its
   * task stayed bound to the STL/3MF (analysis `needs_preparation`) with no on-device
   * file, so dispatching it hit `NO_FILE` or was blocked as an un-prepared model.
   * After promotion the task's executable artifact IS the sliced output (analysis
   * `schedulable`), `metadata.file` is the on-device path, and — for a printer-scoped
   * variant — the task is pinned to that printer. The dispatch gate then reads the
   * OUTPUT's clean analysis, so a start uses exactly the vetted ready variant and its
   * analysis, never the raw model.
   *
   * Fail-closed: the output must pass {@link evaluateSliceOutput} (completed,
   * `schedulable`, no blocker) or promotion is refused. The file is not pushed to the
   * printer here — that is a separate, explicit step (`DeviceArtifactService.prepare`)
   * whose result the dispatch pre-flight verifies before any start command.
   *
   * **Idempotent**: promoting the same variant twice does not create a second queue
   * entry, a second task or a duplicate binding — the second call re-reads the same
   * task, sees the binding already matches, and returns it unchanged. Promoting a
   * *different* variant onto a task that already holds a live assignment or run is
   * refused rather than silently re-pointed.
   */
  promoteSliceVariant(
    variantId: string,
    input: { onDeviceFile?: string | null } = {},
    actor?: string
  ): TaskDetail {
    return this.store.transaction(() => {
      const repos = this.store.repositories;
      const who = actor ?? this.ctx.defaultActor;
      const iso = this.ctx.nowIso();

      const variant = repos.sliceVariants.getById(variantId);
      if (!variant) throw new NotFoundError(`Вариант слайсинга «${variantId}»`);
      if (variant.state !== "ready" || !variant.outputArtifactId) {
        throw new JobError(
          `Вариант «${variantId}» не готов к постановке в очередь (состояние «${variant.state}») — нужен ready-вариант с готовым файлом`
        );
      }

      const output = repos.artifacts.getById(variant.outputArtifactId);
      if (!output) throw new NotFoundError(`Выходной артефакт «${variant.outputArtifactId}»`);

      // The output must be a safe, verified, schedulable file — the same bar the
      // slice pipeline and the dispatch gate use. Never promote anything else.
      const analysis = variant.outputAnalysisId
        ? repos.artifactAnalyses.getById(variant.outputAnalysisId)
        : repos.artifactAnalyses.latestForArtifact(output.id);
      if (!analysis) throw new JobError("У выходного файла нет анализа — постановка в очередь запрещена");
      const gate = evaluateSliceOutput(analysis);
      if (!gate.ok) throw new JobError(`Нельзя поставить в очередь непроверенный файл: ${gate.reason}`);

      const task = repos.tasks.getById(variant.taskId);
      if (!task) throw new NotFoundError(`Задание «${variant.taskId}»`);
      if (!PROMOTABLE_TASK_STATES.has(task.state)) {
        throw new JobError(
          `Задание «${task.title}» в состоянии «${task.state}» — постановка слайса в очередь недоступна`
        );
      }

      // A fresh promotion can come from the history or a batch, long after
      // preparation. Do not rebind an obsolete result to the current model.
      if (task.sliceVariantId !== variant.id && !variant.metadata.reprintOf) {
        const source = repos.artifacts.getById(variant.sourceArtifactId);
        if (!source) throw new JobError("Исходная модель недоступна");
        const sourceAnalysis = repos.artifactAnalyses.latestForArtifact(source.id);
        const geometry = readSourceGeometry(sourceAnalysis);
        const plate = resolvePlateForSlice(source, sourceAnalysis, geometry.plateCount);
        if ("blocked" in plate) throw new JobError(plate.blocked.message);
        if (!matchesSlicePlate(variant, plate.plate)) {
          throw new JobError("Пластина не совпадает с нарезкой. Нарежьте выбранную пластину заново.");
        }
        const scale = evaluateSliceScale({
          pinned: readPinnedSliceScale(variant),
          current: resolveSliceScale(geometry.fileDeclaresUnit, readModelScale(source))
        });
        if (scale.mismatch) throw new JobError(scale.reason!);
      }

      // Re-pointing a task that is already bound to a *different* variant would
      // invalidate any assignment/plan built on the old one behind the operator's
      // back. Refuse while anything live still references it; the operator cancels
      // the assignment (or the task) first.
      if (task.sliceVariantId !== null && task.sliceVariantId !== variant.id) {
        const live = repos.assignments
          .listByTask(task.id)
          .find((a) => a.state !== "CANCELLED" && a.state !== "RELEASED");
        if (live) {
          throw new JobError(
            `Задание «${task.title}» уже назначено по варианту «${task.sliceVariantId}» (назначение ${live.id}) — снимите назначение перед сменой варианта`
          );
        }
      }

      // The on-device path a dispatch will start.
      //
      // The *name* is always generated from the output artifact (sanitized stem +
      // content hash), never taken verbatim: two tasks whose models share a name
      // would otherwise share one device slot, and preparing the second would
      // overwrite the first one's bytes while both records still read VERIFIED.
      // An operator override may choose the directory (and influence the stem),
      // but not defeat the content suffix.
      // The *extension* is the target device's container, not the artifact's: the
      // same sliced G-code is `x.gcode` on Klipper and an `x.gcode.3mf` plate
      // package on a Bambu, because that is what each firmware starts. Resolving
      // the printer here (rather than at prepare time) keeps the recorded path,
      // the uploaded file and the start command naming one and the same thing.
      const rawFile = input.onDeviceFile?.trim() || output.name;
      const targetPrinter =
        (variant.targetPrinterId ?? task.pinnedPrinterId) !== null
          ? this.ctx.resolvePrinter((variant.targetPrinterId ?? task.pinnedPrinterId) as string)
          : undefined;
      let onDeviceFile: string;
      try {
        const slash = rawFile.replace(/\\/g, "/").lastIndexOf("/");
        const dir = slash === -1 ? "" : rawFile.slice(0, slash);
        const name = buildDeviceFileName({ name: rawFile, sha256: output.sha256 }, targetPrinter);
        onDeviceFile = normalizeStartablePath(dir ? `${dir}/${name}` : name, targetPrinter);
      } catch (error) {
        if (error instanceof ValidationError) throw error;
        throw new ValidationError(`Недопустимый путь файла на устройстве: «${rawFile}»`);
      }

      // A printer-scoped variant pins its printer so the start goes to the exact
      // device the file was sliced for; a class-scoped one leaves placement open.
      const pinnedPrinterId = variant.targetPrinterId ?? task.pinnedPrinterId;
      if (pinnedPrinterId) this.ctx.assertJobTarget(pinnedPrinterId);

      // Idempotency: an identical repeat is a no-op. Everything below is a write,
      // so bail out *before* it rather than re-auditing and re-versioning the row.
      const alreadyBound =
        task.state === "QUEUED" &&
        task.sliceVariantId === variant.id &&
        task.artifactId === output.id &&
        task.onDeviceFile === onDeviceFile;
      const existingEntry = repos.queue.findByTaskId(task.id);
      if (alreadyBound && existingEntry?.state === "WAITING") {
        return this.queries.getTaskDetail(task.id);
      }

      // ── Atomic bind: the task's executable becomes the sliced output ──────────
      if (task.state !== "QUEUED") {
        assertTransition("задание", PRINT_TASK_TRANSITIONS, task.state, "QUEUED");
      }
      repos.tasks.update({
        ...task,
        // Typed binding (migration 009): the queue now references the exact slice,
        // its source model and the on-device path — not a free-form metadata blob.
        artifactId: output.id,
        sliceVariantId: variant.id,
        sourceArtifactId: variant.sourceArtifactId,
        onDeviceFile,
        state: "QUEUED",
        reason: null,
        targetPrinter: variant.targetPrinterId ?? task.targetPrinter,
        pinnedPrinterId,
        metadata: {
          ...task.metadata,
          // Kept for the legacy queue projection, which still reads metadata.file.
          file: onDeviceFile,
          outputAnalysisId: analysis.id
        },
        updatedAt: iso
      });
      if (task.sliceVariantId !== null && task.sliceVariantId !== variant.id) {
        this.ctx.invalidatePlacementsFor(task.id, "задание пересобрано другим вариантом слайсинга", who);
      }
      this.ctx.recordAudit({
        entityType: "print_task",
        entityId: task.id,
        action: "slice_promoted",
        from: task.state,
        to: "QUEUED",
        actor: who,
        detail: {
          variantId: variant.id,
          outputArtifactId: output.id,
          outputSha256: output.sha256,
          profileSetId: variant.profileSetId,
          file: onDeviceFile
        }
      });

      // Ensure a WAITING queue entry: create one for a task that had none (an
      // upload draft), un-hold a held one, and leave an already-waiting one be.
      const entry = existingEntry;
      if (!entry) {
        const created: QueueEntry = {
          id: newId(ID_PREFIX.queueEntry),
          taskId: task.id,
          position: this.ctx.nextPosition(),
          state: "WAITING",
          enqueuedAt: iso,
          updatedAt: iso,
          version: 1
        };
        repos.queue.insert(created);
        this.ctx.recordAudit({ entityType: "queue_entry", entityId: created.id, action: "enqueued", to: "WAITING", actor: who });
      } else if (entry.state === "HELD") {
        this.ctx.transitionEntry(entry, "WAITING", who);
      } else if (entry.state === "RELEASED") {
        throw new JobError(
          `Задание «${task.title}» уже покинуло очередь (запись ${entry.id} RELEASED) — создайте новое задание`
        );
      }

      return this.queries.getTaskDetail(task.id);
    });
  }

  /**
   * Updates a task's scheduling parameters (priority, notBefore, deadline,
   * day/night preference, unattended permission, material). Refuses on a terminal
   * or in-flight task, and honours an optional optimistic `expectedVersion`.
   */
  setTaskScheduling(id: string, patch: TaskSchedulingPatch, actor?: string): PrintTask {
    return this.store.transaction(() => {
      const task = this.queries.getTask(id);
      if (patch.expectedVersion !== undefined && patch.expectedVersion !== task.version) {
        throw new VersionConflictError("задания", id, patch.expectedVersion);
      }
      if (isTaskTerminal(task.state) || task.state === "PRINTING" || task.state === "DISPATCHING") {
        throw new ValidationError(
          `Параметры планирования нельзя менять для задания в состоянии «${task.state}»`
        );
      }
      const pinned = patch.pinnedPrinterId === undefined ? task.pinnedPrinterId : patch.pinnedPrinterId?.trim() || null;
      if (patch.pinnedPrinterId !== undefined && pinned) this.ctx.assertJobTarget(pinned);
      const pinChanged = pinned !== task.pinnedPrinterId;
      const notBefore =
        patch.notBefore === undefined ? task.notBefore : parseIsoOrNull(patch.notBefore, "notBefore");
      const deadline =
        patch.deadline === undefined ? task.deadline : parseIsoOrNull(patch.deadline, "deadline");
      // Validate the *effective* pair — a patch that moves only one of the two can
      // still leave notBefore after the deadline.
      assertWindowOrder(notBefore, deadline);
      const next: PrintTask = {
        ...task,
        pinnedPrinterId: pinned,
        targetPrinter: pinChanged && pinned ? pinned : task.targetPrinter,
        priority: patch.priority === undefined ? task.priority : normalizePriority(patch.priority, task.priority),
        notBefore,
        deadline,
        ...timePreference(
          patch.dayNightPreference ??
            (typeof patch.night === "boolean"
              ? patch.night
                ? "night"
                : task.dayNightPreference === "night"
                  ? "any"
                  : task.dayNightPreference
              : task.dayNightPreference)
        ),
        unattendedAllowed:
          typeof patch.unattendedAllowed === "boolean" ? patch.unattendedAllowed : task.unattendedAllowed,
        material: patch.material === undefined ? task.material : patch.material?.trim() || null,
        // An explicit operator choice must survive future analysis refreshes.
        metadata: patch.material === undefined ? task.metadata : { ...task.metadata, materialAnalysisId: null },
        updatedAt: this.ctx.nowIso()
      };
      const paramsChanged = next.priority !== task.priority || next.notBefore !== task.notBefore ||
        next.deadline !== task.deadline || next.dayNightPreference !== task.dayNightPreference ||
        next.unattendedAllowed !== task.unattendedAllowed || next.material !== task.material ||
        next.metadata.materialAnalysisId !== task.metadata.materialAnalysisId;
      if (!paramsChanged && !pinChanged) return task;
      const saved = this.store.repositories.tasks.update(next);
      const reason = pinChanged ? "изменено закрепление принтера" : "изменены параметры планирования";
      this.ctx.invalidatePlacementsFor(task.id, reason, actor);
      if (pinChanged) this.ctx.recordAudit({
        entityType: "print_task",
        entityId: id,
        action: pinned ? "pinned" : "unpinned",
        actor,
        detail: { printerId: pinned }
      });
      if (paramsChanged) this.ctx.recordAudit({
        entityType: "print_task",
        entityId: task.id,
        action: "scheduling_updated",
        actor,
        detail: {
          priority: saved.priority,
          notBefore: saved.notBefore,
          deadline: saved.deadline,
          dayNight: saved.dayNightPreference,
          night: saved.night,
          unattended: saved.unattendedAllowed
        }
      });
      return saved;
    });
  }

  /**
   * Re-derives the on-device file name for the printer a launch is about to use.
   *
   * The container is a property of the *target firmware*, not of the artifact:
   * the same sliced G-code is `x.gcode` on Klipper and an `x.gcode.3mf` plate
   * package on a Bambu. Promotion resolves that when the slice variant names a
   * printer — but an uploaded executable is queued before any printer is chosen,
   * so its name was built from its own extension and would reach a Bambu as
   * `.gcode` holding 3MF bytes.
   *
   * Three guards, each of which makes this safe to call on the launch path:
   *
   *  - it only ever rewrites a name **we generated** (`isGeneratedDeviceFileName`),
   *    so an operator's hand-picked path survives untouched;
   *  - it is a no-op when the name is already right, so it neither versions the
   *    row nor writes an audit line on the common path;
   *  - it refuses while anything has already been delivered to that name, because
   *    renaming underneath a verified device file would orphan the bytes and
   *    silently invalidate the delivery record that vouches for them.
   */
  retargetDeviceFile(id: string, printerId: string, actor?: string): PrintTask {
    return this.store.transaction(() => {
      const repos = this.store.repositories;
      const task = this.queries.getTask(id);
      const artifact = task.artifactId ? repos.artifacts.getById(task.artifactId) : null;
      if (!artifact || !task.onDeviceFile) return task;

      const printer = this.ctx.resolvePrinter(printerId);
      if (!printer) return task;

      const current = task.onDeviceFile;
      const identity = { name: artifact.name, sha256: artifact.sha256 };
      // Not ours to rename.
      if (!isGeneratedDeviceFileName(current, identity, undefined) &&
          !isGeneratedDeviceFileName(current, identity, printer)) {
        return task;
      }

      const slash = current.replace(/\\/g, "/").lastIndexOf("/");
      const dir = slash === -1 ? "" : current.slice(0, slash);
      const name = buildDeviceFileName(identity, printer);
      const next = normalizeStartablePath(dir ? `${dir}/${name}` : name, printer);
      if (next === current) return task;

      if (repos.deviceArtifacts.findBySlot(printerId, current)) {
        throw new JobError(
          `Файл «${current}» уже подготовлен на «${printer.name}» — переименование сломало бы проверенную доставку`
        );
      }

      const saved = repos.tasks.update({
        ...task,
        onDeviceFile: next,
        metadata: { ...task.metadata, file: next },
        updatedAt: this.ctx.nowIso()
      });
      this.ctx.recordAudit({
        entityType: "print_task",
        entityId: task.id,
        action: "device_file_retargeted",
        actor,
        detail: { printerId, from: current, to: next, protocol: printer.protocol }
      });
      return saved;
    });
  }

  /** Pins a task to a specific printer (also updates the `targetPrinter` hint). */
  pinPrinter(id: string, printerId: string, actor?: string): PrintTask {
    const pinned = printerId.trim();
    if (!pinned) throw new ValidationError("Не указан принтер для закрепления");
    return this.setTaskScheduling(id, { pinnedPrinterId: pinned }, actor);
  }

  /** Removes a task's printer pin (leaves the soft `targetPrinter` hint intact). */
  unpinPrinter(id: string, actor?: string): PrintTask {
    return this.setTaskScheduling(id, { pinnedPrinterId: null }, actor);
  }
}

/**
 * **The single source of truth for "when may this run", projected onto both
 * columns.**
 *
 * `PrintTask` carries a `dayNightPreference` enum *and* a `night` boolean, and
 * the pair was a trap: the enum was written by three code paths and read by
 * none, while `night` was the one the dispatch gate actually consulted. An
 * operator who set the preference to «ночью» through the scheduler API got a task
 * the night gate refused, because the boolean beside it still said false — two
 * fields describing one fact, kept in step by hand.
 *
 * The enum is now the field. `night` is its persisted projection and is only ever
 * written through here, so the two cannot disagree; every reader may keep using
 * whichever it already used.
 *
 * Deliberately NOT merged with `unattendedAllowed`, which answers a different
 * question — *whether* a job may run with nobody present, not *when* it may run.
 * A daytime print left running over lunch is unattended; a 23:00 print with an
 * operator watching is not.
 */
function timePreference(preference: DayNightPreference): {
  dayNightPreference: DayNightPreference;
  night: boolean;
} {
  return { dayNightPreference: preference, night: preference === "night" };
}

/**
 * Coerces an operator-supplied priority: absent/non-finite falls back, and a value
 * outside the allowed band is a `ValidationError` (400) rather than silently
 * clamped — an unbounded priority (e.g. `1e308`) would make the whole planning
 * score `Infinity` and swamp every other factor.
 */
function normalizePriority(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  if (value < PRIORITY_MIN || value > PRIORITY_MAX) {
    throw new ValidationError(`Приоритет должен быть в диапазоне ${PRIORITY_MIN}…${PRIORITY_MAX}`);
  }
  return value;
}

/**
 * Rejects an impossible scheduling window: a `notBefore` at or after the `deadline`
 * is unsatisfiable, so it fails loudly at write time instead of surfacing only as a
 * warning buried in a later plan. Either side null (no bound) is always fine.
 */
function assertWindowOrder(notBefore: string | null, deadline: string | null): void {
  if (notBefore === null || deadline === null) return;
  const nb = Date.parse(notBefore);
  const dl = Date.parse(deadline);
  if (Number.isFinite(nb) && Number.isFinite(dl) && nb >= dl) {
    throw new ValidationError(
      `«notBefore» (${notBefore}) не может быть позже дедлайна (${deadline})`
    );
  }
}

/**
 * Normalises an optional ISO timestamp: `null`/empty clears it, a valid ISO
 * string is canonicalised, and anything unparseable is a `ValidationError` (so a
 * bad `notBefore`/`deadline` fails loudly instead of silently becoming null).
 */
function parseIsoOrNull(value: string | null | undefined, field: string): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) throw new ValidationError(`Поле «${field}» — некорректная дата: «${value}»`);
  return new Date(ms).toISOString();
}
