import { JobError, ValidationError } from "../../core/errors";
import { ACTIVE_RUN_STATES } from "../../domain/print/types";
import type { PrintQueueStore } from "../../domain/print/repositories";
import {
  ASSIGNMENT_TRANSITIONS,
  assertTransition,
  BED_CYCLE_TRANSITIONS,
  PRINT_TASK_TRANSITIONS,
  QUEUE_ENTRY_TRANSITIONS
} from "../../domain/print/states";
import type { Assignment, BedCycle, PrintTask, QueueEntry } from "../../domain/print/types";
import { recordAuditEvent, type AuditInput } from "../audit";
import type { PrinterConfig } from "../../infra/printers/config";
import { requireCapability } from "../../infra/printers/capabilities";

/** How a queue reservation is positioned relative to the current tail. */
export const POSITION_STEP = 10;

/**
 * Shared collaborator state and cross-cutting helpers for the print-queue use
 * cases (task commands, queue commands, queries). Owns the audited state
 * transitions so every module moves entities through the same domain-checked,
 * audit-appending path. Not exported outside `app/printQueue`.
 */
/**
 * The narrow slice of the manual-operations service the queue needs: when an
 * assignment is withdrawn, the interventions opened *for* it stop being work
 * anyone should do. Injected as a port so `app/printQueue` keeps no dependency
 * on `app/operations`, and so a store built without the operations model still
 * behaves (the cascade is simply absent).
 */
export interface AssignmentOperationsPort {
  cancelForAssignment(assignmentId: string, reason: string, actor?: string): unknown;
}

export class PrintQueueContext {
  readonly now: () => Date;
  readonly defaultActor: string;
  private readonly resolvePrinterFn: ((printerId: string) => PrinterConfig | undefined) | null;
  private readonly isPrinterConfiguredFn: ((printerId: string) => boolean) | null;
  private readonly operations: AssignmentOperationsPort | null;

  constructor(
    readonly store: PrintQueueStore,
    options: {
      now?: () => Date;
      actor?: string;
      isPrinterConfigured?: (printerId: string) => boolean;
      resolvePrinter?: (printerId: string) => PrinterConfig | undefined;
      operations?: AssignmentOperationsPort;
    } = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.defaultActor = options.actor ?? "operator";
    this.isPrinterConfiguredFn = options.isPrinterConfigured ?? null;
    this.resolvePrinterFn = options.resolvePrinter ?? null;
    this.operations = options.operations ?? null;
  }

  nowIso(): string {
    return this.now().toISOString();
  }

  recordAudit(input: AuditInput): void {
    recordAuditEvent(this.store, () => this.nowIso(), this.defaultActor, input);
  }

  /**
   * The farm config for a printer id, when a resolver is wired.
   *
   * Needed wherever a decision depends on what the *target device* can do rather
   * than on the task alone — today that is the on-device file name, whose
   * extension is the container that printer starts (`.gcode` for Klipper, a
   * `.gcode.3mf` plate package for Bambu). Absent resolver ⇒ `undefined`, and the
   * caller falls back to the G-code default.
   */
  resolvePrinter(printerId: string): PrinterConfig | undefined {
    return this.resolvePrinterFn?.(printerId);
  }

  /** Job support belongs to the adapter, independent of current reachability.
   * Legacy free-text hints may also refer to a printer not yet configured. */
  assertJobTarget(printerId: string, hintOnly = false): void {
    const printer = this.resolvePrinter(printerId);
    if (!hintOnly && ((this.resolvePrinterFn && !printer) || this.isPrinterConfiguredFn?.(printerId) === false)) {
      throw new ValidationError(`Принтер «${printerId}» отсутствует в конфигурации фермы`);
    }
    if (printer) requireCapability(printer, "supportsJobs", "принтер подключён только для наблюдения");
  }

  nextPosition(): number {
    const max = this.store.repositories.queue.maxPosition();
    return (max ?? 0) + POSITION_STEP;
  }

  // ── Audited state transitions ────────────────────────────────────────────────

  transitionTask(
    task: PrintTask,
    to: PrintTask["state"],
    patch: Partial<Pick<PrintTask, "reason" | "targetPrinter">>,
    action: string,
    actor?: string
  ): PrintTask {
    assertTransition("задание", PRINT_TASK_TRANSITIONS, task.state, to);
    const saved = this.store.repositories.tasks.update({
      ...task,
      ...patch,
      state: to,
      updatedAt: this.nowIso()
    });
    this.recordAudit({
      entityType: "print_task",
      entityId: task.id,
      action,
      from: task.state,
      to,
      actor
    });
    return saved;
  }

  transitionEntry(entry: QueueEntry, to: QueueEntry["state"], actor?: string): QueueEntry {
    assertTransition("запись очереди", QUEUE_ENTRY_TRANSITIONS, entry.state, to);
    const saved = this.store.repositories.queue.update({
      ...entry,
      state: to,
      updatedAt: this.nowIso()
    });
    this.recordAudit({
      entityType: "queue_entry",
      entityId: entry.id,
      action: "transition",
      from: entry.state,
      to,
      actor
    });
    return saved;
  }

  transitionAssignment(assignment: Assignment, to: Assignment["state"], actor?: string): Assignment {
    assertTransition("назначение", ASSIGNMENT_TRANSITIONS, assignment.state, to);
    const saved = this.store.repositories.assignments.update({
      ...assignment,
      state: to,
      updatedAt: this.nowIso()
    });
    this.recordAudit({
      entityType: "assignment",
      entityId: assignment.id,
      action: "transition",
      from: assignment.state,
      to,
      actor
    });
    return saved;
  }

  transitionBed(bed: BedCycle, to: BedCycle["state"], actor?: string): BedCycle {
    assertTransition("цикл стола", BED_CYCLE_TRANSITIONS, bed.state, to);
    const saved = this.store.repositories.bedCycles.update({
      ...bed,
      state: to,
      clearedAt: to === "CLEAR" ? this.nowIso() : bed.clearedAt,
      updatedAt: this.nowIso()
    });
    this.recordAudit({
      entityType: "bed_cycle",
      entityId: bed.id,
      action: "transition",
      from: bed.state,
      to,
      actor
    });
    return saved;
  }

  /**
   * Withdraws an assignment that has **no live run**, and leaves its bed in a
   * state nobody has to trust.
   *
   * This used to mark a RUNNING/PAUSED run `CANCELLED` itself — a print that was
   * still running on the machine, logically ended by a database write — and send
   * the reserved bed back to `CLEAR` while the start command might be in flight.
   * Neither is a thing a queue edit may decide. A live run is refused here
   * outright (stopping it is a physical command, and the run follows from what
   * the printer then reports); a bed is only ever moved *away* from free.
   */
  unwindAssignment(assignment: Assignment, to: "CANCELLED" | "RELEASED", actor?: string): void {
    const repos = this.store.repositories;
    const live = repos.printRuns
      .listByTask(assignment.taskId)
      .find((run) => run.assignmentId === assignment.id && ACTIVE_RUN_STATES.includes(run.state));
    if (live) {
      throw new JobError(
        `Назначение ${assignment.id} исполняется (печать ${live.id}, ${live.state}) — снять его можно только после того, как принтер подтвердит исход`,
        { assignmentId: assignment.id, runId: live.id, runState: live.state }
      );
    }
    this.transitionAssignment(assignment, to, actor);

    // Interventions queued *for this assignment* (a nozzle change it needed, a
    // material swap) are no longer anybody's work — cancelled so the printer is
    // not held for a job that is gone. A bed-clearance operation is deliberately
    // NOT cancelled by this cascade: withdrawing an assignment does not take the
    // part off the plate (see `cancelForAssignment`).
    this.operations?.cancelForAssignment(
      assignment.id,
      to === "CANCELLED" ? "назначение отменено" : "назначение закрыто",
      actor
    );

    if (assignment.bedCycleId) {
      const bed = repos.bedCycles.getById(assignment.bedCycleId);
      if (bed) {
        // A reservation is only made inside the dispatch transaction, together
        // with the run that owns it — so a RESERVED bed with no live run left is a
        // leftover whose physical outcome nobody recorded. It goes to UNKNOWN for
        // a person to confirm, never straight back to CLEAR. A bed that ran may
        // hold a part → AWAITING_CLEARANCE.
        if (bed.state === "RESERVED") this.transitionBed(bed, "UNKNOWN", actor);
        else if (bed.state === "RUNNING") this.transitionBed(bed, "AWAITING_CLEARANCE", actor);
      }
    }
  }

  /**
   * A queue change under a placement invalidates that placement.
   *
   * Editing priority/deadline/order or parking a task changes the very inputs a
   * plan was computed from, so any *not-yet-started* assignment for it stops
   * being executable and its plan is flagged stale — the operator must replan.
   * Exactly the scope the brief allows: only `PROPOSED` assignments are touched.
   * A `RESERVED` one is a dispatch already in flight and an `ACTIVE` one is a
   * live print — neither is ever rewritten from a queue edit.
   */
  invalidatePlacementsFor(taskId: string, reason: string, actor?: string): void {
    const repos = this.store.repositories;
    for (const assignment of repos.assignments.listByTask(taskId)) {
      if (assignment.state !== "PROPOSED" || assignment.invalidatedAt) continue;
      repos.assignments.update({
        ...assignment,
        invalidatedAt: this.nowIso(),
        invalidatedReason: reason,
        updatedAt: this.nowIso()
      });
      this.recordAudit({
        entityType: "assignment",
        entityId: assignment.id,
        action: "invalidated",
        actor,
        detail: { reason, taskId, planId: assignment.planId }
      });
      if (assignment.planId) this.markPlanStale(assignment.planId, reason, actor);
    }
  }

  /**
   * Flags a confirmed plan as superseded-by-reality without cancelling it: the
   * assignments already running must keep their plan, so the plan stays `ACTIVE`
   * and carries a stale marker the UI surfaces as "требуется перепланирование".
   */
  private markPlanStale(planId: string, reason: string, actor?: string): void {
    const repos = this.store.repositories;
    const plan = repos.plans.getById(planId);
    if (!plan || plan.state !== "ACTIVE" || plan.metadata.staleSince) return;
    repos.plans.update({
      ...plan,
      metadata: { ...plan.metadata, staleSince: this.nowIso(), staleReason: reason },
      updatedAt: this.nowIso()
    });
    this.recordAudit({
      entityType: "plan",
      entityId: planId,
      action: "stale",
      actor,
      detail: { reason }
    });
  }

  holdEntryFor(taskId: string, actor?: string): void {
    const entry = this.store.repositories.queue.findByTaskId(taskId);
    if (entry && entry.state === "WAITING") {
      this.transitionEntry(entry, "HELD", actor);
    }
  }
}

export function isTaskTerminal(state: PrintTask["state"]): boolean {
  return state === "COMPLETED" || state === "FAILED" || state === "CANCELLED";
}
