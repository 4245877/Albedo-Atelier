import { ValidationError } from "../../core/errors";
import { ID_PREFIX, newId } from "../../domain/print/ids";
import type { MaterialOverride } from "../../domain/print/types";
import { buildNightGateInfo } from "../readModels/buildNightGateInfo";
import type { EligibilityQueries } from "./eligibility";
import {
  evaluateNightGate,
  selectNightSlots,
  type NightEvaluation
} from "../../domain/scheduling/night";
import type { SchedulerContext } from "./context";
import type { EvidenceResolver } from "./evidence";
import type { NightCandidatesReport } from "./types";

/** Default validity of a material override when the operator gives no window (a night's worth). */
const DEFAULT_OVERRIDE_VALID_HOURS = 16;

/**
 * Night (unattended) queries: the night-gate evaluation for every schedulable
 * task × printer, and the operator material overrides that stand in for the
 * remaining-filament telemetry the farm lacks. Every decision is delegated to
 * the pure domain gate (`domain/scheduling/night`); this module only resolves
 * evidence and persists overrides.
 */
export class NightQueries {
  constructor(
    private readonly ctx: SchedulerContext,
    private readonly evidence: EvidenceResolver,
    private readonly eligibility: EligibilityQueries
  ) {}

  /** Evaluates the night (unattended) gate for every schedulable task, one slot per printer. */
  nightCandidates(): NightCandidatesReport {
    const printers = this.ctx.listPrinters();
    const tasks = this.evidence.schedulableTasks();
    const evaluations: NightEvaluation[] = [];
    for (const printer of printers) {
      // Read the same spool assertion once per printer and report. Its coverage
      // still has to be compared with each job's own buffered duration.
      const override = tasks.length && printer.materialRemainingSufficient === null
        ? this.activeMaterialOverride(printer.id) : null;
      for (const task of tasks) {
        const preflight = this.eligibility.evaluateFor(task, printer, { mode: "night", stage: "preflight" });
        const seconds = preflight.nightWindowFit ? preflight.nightWindowFit.bufferedEtaMinutes * 60 : null;
        const input = {
          taskId: task.id, printerId: printer.id, priority: task.priority, preflight,
          materialSufficient: printer.materialRemainingSufficient ?? this.overrideCovers(override, seconds)
        };
        evaluations.push(evaluateNightGate(input, this.ctx.config.nightWindow));
      }
    }
    const { chosen, rejected } = selectNightSlots(evaluations);
    const titleOf = new Map(tasks.map((t) => [t.id, t.title]));
    const refusals = evaluations.filter((e) => !e.eligible).map((e) => ({
      taskId: e.taskId, title: titleOf.get(e.taskId)!, printerId: e.printerId, reasons: e.blockers
    }));
    for (const r of rejected) refusals.push({
      taskId: r.taskId, title: titleOf.get(r.taskId)!, printerId: r.printerId, reasons: [r.reason]
    });
    if (!printers.length) {
      for (const task of tasks) refusals.push({
        taskId: task.id, title: task.title, printerId: "", reasons: ["Нет доступных принтеров"]
      });
    }
    return {
      window: this.ctx.config.nightWindow,
      safetyBufferRatio: this.ctx.config.nightSafetyBufferRatio,
      candidates: chosen.map((c) => {
        const gate = buildNightGateInfo({
          store: this.ctx.store,
          resolvePrinter: (ref) => {
            const key = ref.trim().toLowerCase();
            return printers.find((p) => p.id.toLowerCase() === key || p.name.toLowerCase() === key);
          },
          evaluateEligibility: (request) => this.eligibility.evaluate(request)
        }, c.taskId, c.printerId);
        const startBlockers = gate?.blockers ?? ["Задание недоступно"];
        return { taskId: c.taskId, title: titleOf.get(c.taskId)!, printerId: c.printerId, bufferedEtaSeconds: c.bufferedEtaSeconds,
          preliminary: c.preliminary, canStartNow: startBlockers.length === 0, startBlockers };
      }),
      rejected: refusals
    };
  }

  /**
   * Records the operator assertion "this printer has enough loaded filament" —
   * the manual stand-in for the remaining-material telemetry the farm lacks, and
   * the only thing that lets a night candidate clear the material gate. The printer
   * must exist in the farm config; the assertion carries an author and an expiry.
   */
  setMaterialOverride(
    printerId: string,
    input: {
      sufficient?: boolean;
      coverageHours?: number | null;
      note?: string | null;
      validForHours?: number | null;
      author?: string;
    } = {}
  ): MaterialOverride {
    const id = printerId.trim();
    if (!id) throw new ValidationError("Не указан принтер");
    if (!this.ctx.listPrinters().some((p) => p.id === id)) {
      throw new ValidationError(`Принтер «${id}» отсутствует в конфигурации фермы`);
    }
    const coverageHours =
      input.coverageHours === null || input.coverageHours === undefined
        ? null
        : requirePositive(input.coverageHours, "coverageHours");
    const validForHours =
      input.validForHours === null || input.validForHours === undefined
        ? DEFAULT_OVERRIDE_VALID_HOURS
        : requirePositive(input.validForHours, "validForHours");

    const nowMs = this.ctx.config.now().getTime();
    const iso = new Date(nowMs).toISOString();
    return this.ctx.store.transaction(() => {
      const override: MaterialOverride = {
        id: newId(ID_PREFIX.materialOverride),
        printerId: id,
        sufficient: input.sufficient !== false,
        coverageHours,
        note: input.note?.trim() || null,
        author: input.author ?? this.ctx.actor,
        createdAt: iso,
        expiresAt: new Date(nowMs + validForHours * 3_600_000).toISOString(),
        version: 1,
        metadata: {}
      };
      this.ctx.store.repositories.materialOverrides.insert(override);
      this.ctx.recordAudit({
        entityType: "material_override",
        entityId: override.id,
        action: "created",
        actor: input.author,
        detail: { printerId: id, sufficient: override.sufficient, coverageHours, validForHours }
      });
      return override;
    });
  }

  /** The active (unexpired) material override for every printer that has one. */
  listActiveMaterialOverrides(): MaterialOverride[] {
    return this.ctx.listPrinters()
      .map((p) => this.activeMaterialOverride(p.id))
      .filter((o): o is MaterialOverride => o !== null);
  }

  // ── Internals ─────────────────────────────────────────────────────────────────

  /** Additional forecast filter. Neither this assertion nor the ETA reserves stock. */
  private overrideCovers(
    override: MaterialOverride | null,
    bufferedEtaSeconds: number | null
  ): boolean | null {
    if (!override) return null;
    if (!override.sufficient) return false;
    if (override.coverageHours === null) return true; // a blanket "enough" assertion
    if (bufferedEtaSeconds === null) return null; // can't verify coverage against an unknown ETA
    return bufferedEtaSeconds <= override.coverageHours * 3600;
  }

  /** The newest still-valid (unexpired) material override for a printer, or null. */
  private activeMaterialOverride(printerId: string): MaterialOverride | null {
    const nowMs = this.ctx.config.now().getTime();
    for (const override of this.ctx.store.repositories.materialOverrides.listByPrinter(printerId)) {
      if (override.expiresAt === null) return override;
      const expMs = Date.parse(override.expiresAt);
      if (!Number.isFinite(expMs) || expMs > nowMs) return override;
    }
    return null;
  }
}

/** A finite, strictly-positive number, else a 400 — for operator-supplied hours. */
function requirePositive(value: number, field: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new ValidationError(`Поле «${field}» должно быть положительным числом`);
  }
  return value;
}
