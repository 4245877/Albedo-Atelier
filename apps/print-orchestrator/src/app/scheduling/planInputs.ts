import { isDeepStrictEqual } from "node:util";
import { OPEN_OPERATION_STATES } from "../../domain/operations/types";
import type { Assignment, Plan } from "../../domain/print/types";
import type { SchedulerContext } from "./context";
import type { SchedulerPrinterRef } from "./types";

function ref(row: { id: string; version: number } | null) {
  return row && [row.id, row.version];
}

/** Persist only the input identities and planning facts, never device credentials,
 * poll timestamps, a ticking ETA or the current wall clock. */
export function planInputs(
  ctx: SchedulerContext,
  printers: SchedulerPrinterRef[],
  active: Plan | null,
  placements: { frozen: Assignment[]; released: Assignment[] },
  proposals: Pick<Assignment, "id" | "version">[]
) {
  const repos = ctx.store.repositories;
  const machines = [...printers].sort((a, b) => a.id.localeCompare(b.id));
  const file = (id: string | null) => id && [
    ref(repos.artifacts.getById(id)), ref(repos.artifactAnalyses.latestForArtifact(id))
  ];
  return {
    active: ref(active),
    proposals: [...proposals].sort((a, b) => a.id.localeCompare(b.id)).map(ref),
    placements: [placements.frozen.map(ref), placements.released.map(ref)],
    // Include unplaced jobs and preserve queue order. A task edit need not
    // touch its queue entry, and a reorder need not touch the task.
    queue: repos.queue.listOpen().map((entry) => {
      const task = repos.tasks.getById(entry.taskId);
      if (!task) return [ref(entry), null];
      const variants = task.sliceVariantId
        ? [repos.sliceVariants.getById(task.sliceVariantId)]
        : repos.sliceVariants.listByTask(task.id).filter((v) => v.state === "ready");
      return [ref(entry), ref(task), file(task.artifactId), variants.map((v) =>
        v && [ref(v), ref(repos.profileSets.getById(v.profileSetId)), file(v.sourceArtifactId)]
      )];
    }),
    printers: machines.map((p) => [
      p.id, ref(repos.printers.getById(p.id)), p.model, p.protocol, p.printerClass ?? null,
      p.jobsSupported !== false, p.remoteStartSupported, p.buildVolume, p.nozzleMm,
      p.material, p.supportedMaterials ?? [], p.ams, p.mediaPresent, p.online, p.status,
      p.activeRunState ?? null, (p.printingTimeLeftMs ?? 0) > 0,
      p.faults.filter((fault) => fault.blocksStart).map((fault) => fault.code).sort()
    ]),
    operations: machines.map(({ id }) => {
      const bed = repos.bedCycles.latestByPrinter(id);
      const run = repos.printRuns.findActiveByPrinter(id);
      return [id, bed && [bed.id, bed.state], run && [run.id, run.state, run.startedAt],
        (ctx.config.manualOperations?.(id) ?? repos.manualOperations.listByPrinter(id, OPEN_OPERATION_STATES)).map(ref)];
    }),
    schedule: repos.operators.listActive().map((operator) => [
      ref(operator), repos.scheduleRules.listByOperator(operator.id).map(ref),
      repos.scheduleExceptions.listByOperator(operator.id).map(ref),
      repos.operatorAbsences.listByOperator(operator.id).map(ref)
    ])
  };
}

type Inputs = ReturnType<typeof planInputs>;

export function changedPlanInput(previous: unknown, current: Inputs): string | null {
  if (!previous || typeof previous !== "object" || Array.isArray(previous)) {
    return "для старого черновика нельзя проверить исходные данные";
  }
  const reasons: Record<keyof Inputs, string> = {
    active: "изменился действующий план",
    proposals: "изменились назначения черновика",
    placements: "изменились подтверждённые или ручные назначения",
    queue: "изменились очередь, параметры задания или файлы",
    printers: "изменились состав, настройки или состояние принтеров",
    operations: "изменились печать, состояние стола или операции оператора",
    schedule: "изменилось расписание оператора"
  };
  for (const key of Object.keys(reasons) as (keyof Inputs)[]) {
    if (!isDeepStrictEqual((previous as Record<string, unknown>)[key], current[key])) return reasons[key];
  }
  return null;
}
