import { NotFoundError } from "../../core/errors";
import { taskFileInfo } from "../../domain/print/taskFile";
import type {
  Artifact,
  ArtifactAnalysis,
  Assignment,
  AuditEvent,
  DeviceArtifact,
  DispatchAttempt,
  PrintRun,
  PrintTask,
  QueueEntry
} from "../../domain/print/types";
import type { ManualOperation } from "../../domain/operations/types";
import { OPEN_OPERATION_STATES } from "../../domain/operations/types";
import type { SliceVariant } from "../../domain/slicing/types";
import type { QueueJob } from "../../domain/dashboard/types";
import type { PrintQueueContext } from "./context";
import { toLegacyQueue, type QueueProjectionRow } from "./projection";

/**
 * The full durable chain for one task — what a task-detail API returns, and the
 * one place that answers «почему именно это задание сейчас не печатается».
 *
 * Every link is here on purpose: the source file, its analyses, the slice it was
 * turned into, the queue row, every placement that was tried, what reached the
 * device, every dispatch attempt, every run, and the audit trail that ties them
 * together. Diagnosing a stuck job used to mean opening four screens and
 * correlating ids by eye — which is why nobody did it, and why "задание висит"
 * was normally investigated by cancelling it.
 */
export interface TaskDetail {
  task: PrintTask;
  fileInfo: ReturnType<typeof taskFileInfo>;
  artifact: Artifact | null;
  analyses: ArtifactAnalysis[];
  queueEntry: QueueEntry | null;
  queueRank?: number | null;
  assignments: Assignment[];
  dispatchAttempts: DispatchAttempt[];
  printRuns: PrintRun[];
  audit: AuditEvent[];
  /** The source model, when this task's executable came out of a slice. */
  sourceArtifact: Artifact | null;
  /** Slice variants produced for this task (any state — a failed one explains a lot). */
  sliceVariants: SliceVariant[];
  /** What was delivered to a device for this task's assignments, and its state. */
  deviceArtifacts: DeviceArtifact[];
  /** Open physical interventions on the printers this task is placed on. */
  manualOperations: ManualOperation[];
}

/**
 * Read side of the print queue: tasks, the open queue (raw and as the legacy
 * dashboard projection), the per-task durable chain, and the audit feed. Pure
 * queries — no writes, no transitions.
 */
export class QueueQueries {
  constructor(private readonly ctx: PrintQueueContext) {}

  listTasks(): PrintTask[] {
    return this.ctx.store.repositories.tasks.list();
  }

  getTask(id: string): PrintTask {
    const task = this.ctx.store.repositories.tasks.getById(id);
    if (!task) throw new NotFoundError(`Задание «${id}»`);
    return task;
  }

  /**
   * The task's active run, if any. Exposed narrowly (rather than making callers
   * pull the whole `getTaskDetail` chain) because the execution surface needs
   * exactly one fact from it: whether a start is still awaiting the operator's
   * verdict, in which case nothing about this task is startable.
   */
  findActiveRunByTask(taskId: string): PrintRun | null {
    return this.ctx.store.repositories.printRuns.findActiveByTask(taskId);
  }

  /**
   * The open queue as projection rows, ordered by position.
   *
   * Each row carries the artifact's latest analysis and the task's live
   * assignment alongside the task itself: those two hold the material, nozzle,
   * duration and filament weight the queue card shows, and reading them here
   * (once, next to the task) keeps the projection a pure function of its row.
   */
  listOpenQueue(): QueueProjectionRow[] {
    const repos = this.ctx.store.repositories;
    const entries = repos.queue.listOpen();
    return entries.map((entry) => {
      const task = repos.tasks.getById(entry.taskId);
      if (!task) {
        // A queue_entries row without its task cannot happen (FK ON DELETE
        // CASCADE removes the entry with the task), but narrow defensively.
        throw new NotFoundError(`Задание «${entry.taskId}»`);
      }
      const artifact = task.artifactId ? repos.artifacts.getById(task.artifactId) : null;
      const analysis = artifact
        ? repos.artifactAnalyses.latestForArtifact(artifact.id)
        : null;
      // Newest live assignment wins: an invalidated or superseded placement no
      // longer describes what would run.
      const assignment =
        repos.assignments.listByTask(task.id).filter((a) => a.invalidatedAt === null).at(-1) ?? null;
      // The active run distinguishes "printing" from "dispatched and never
      // confirmed" — two situations the task state alone reports identically
      // (DISPATCHING) and which need opposite things from the operator.
      const run = repos.printRuns.findActiveByTask(task.id);
      return { entry, task, artifact, analysis, assignment, run, fileInfo: taskFileInfo(task, artifact, analysis) };
    });
  }

  /** The open queue projected into the legacy dashboard shape (read-only). */
  projectLegacyQueue(): QueueJob[] {
    return toLegacyQueue(this.listOpenQueue());
  }

  /** The whole durable chain for one task. */
  getTaskDetail(id: string): TaskDetail {
    const repos = this.ctx.store.repositories;
    const task = this.getTask(id);
    const assignments = repos.assignments.listByTask(id);
    // The printers this task has actually been placed on — the only ones whose
    // pending interventions are part of *its* story.
    const printerIds = [...new Set(assignments.map((a) => a.printerId))];
    const artifact = task.artifactId ? repos.artifacts.getById(task.artifactId) : null;
    const analyses = artifact ? repos.artifactAnalyses.listByArtifact(artifact.id) : [];
    return {
      task,
      artifact,
      analyses,
      fileInfo: taskFileInfo(task, artifact, analyses.at(-1) ?? null),
      queueEntry: repos.queue.findByTaskId(id),
      queueRank: (repos.queue.listOpen().findIndex((entry) => entry.taskId === id) + 1) || null,
      assignments,
      dispatchAttempts: assignments.flatMap((a) => repos.dispatchAttempts.listByAssignment(a.id)),
      printRuns: repos.printRuns.listByTask(id),
      audit: repos.audit.listByEntity("print_task", id),
      sourceArtifact:
        task.sourceArtifactId && task.sourceArtifactId !== task.artifactId
          ? repos.artifacts.getById(task.sourceArtifactId)
          : null,
      sliceVariants: repos.sliceVariants.listByTask(id),
      deviceArtifacts: assignments.flatMap((a) => repos.deviceArtifacts.listByAssignment(a.id)),
      manualOperations: printerIds.flatMap((printerId) =>
        repos.manualOperations.listByPrinter(printerId, OPEN_OPERATION_STATES)
      )
    };
  }

  getAssignment(id: string): Assignment {
    const assignment = this.ctx.store.repositories.assignments.getById(id);
    if (!assignment) throw new NotFoundError(`Назначение «${id}»`);
    return assignment;
  }

  /**
   * Every assignment still awaiting or holding execution — the execution view's
   * source. Derived from the open queue (one indexed lookup per queued task)
   * rather than a scan of the never-deleted assignment history.
   */
  listOpenAssignments(): Assignment[] {
    const repos = this.ctx.store.repositories;
    const out: Assignment[] = [];
    for (const entry of repos.queue.listOpen()) {
      for (const assignment of repos.assignments.listByTask(entry.taskId)) {
        if (assignment.state === "RELEASED" || assignment.state === "CANCELLED") continue;
        out.push(assignment);
      }
    }
    return out;
  }

  listAudit(limit?: number): AuditEvent[] {
    return this.ctx.store.repositories.audit.list(limit);
  }
}
