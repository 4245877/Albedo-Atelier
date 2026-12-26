import type { DispatchEligibility } from "../dispatch/eligibility";
import { REASON } from "../dispatch/reasons";
import { windowLengthMinutes } from "./nightWindow";

export interface NightGateInput {
  taskId: string;
  printerId: string;
  priority: number;
  preflight: Pick<DispatchEligibility, "reasons" | "nightWindowFit">;
  /** The scheduler additionally requires a known remaining spool or an operator assertion. */
  materialSufficient: boolean | null;
}

export interface NightEvaluation {
  priority: number;
  taskId: string;
  printerId: string;
  eligible: boolean;
  blockers: string[];
  /** Source ETA + safety buffer (seconds); null when the ETA is unknown. */
  bufferedEtaSeconds: number | null;
  /** Always true — no historical P90 yet, so the buffered ETA is provisional. */
  preliminary: boolean;
}

/** Forecast only. All launch rules, including ETA rounding, come from night dispatch.
 * Outside the window only the current time may be deferred to the next opening. */
export function evaluateNightGate(input: NightGateInput, window: string): NightEvaluation {
  const { reasons, nightWindowFit: fit } = input.preflight;
  const blockers = new Set<string>();
  for (const r of reasons) {
    if (r.severity !== "blocker") continue;
    if (r.code === REASON.NIGHT_WINDOW_TOO_SHORT && fit && !fit.insideWindow) {
      if (fit.bufferedEtaMinutes > (windowLengthMinutes(window) ?? 0)) {
        blockers.add("Печать с запасом длиннее всего ночного окна");
      }
    } else {
      blockers.add(r.message);
    }
  }
  if (input.materialSufficient === null) blockers.add("остаток материала неизвестен");
  if (input.materialSufficient === false) blockers.add("недостаточно материала");

  return {
    priority: input.priority,
    taskId: input.taskId,
    printerId: input.printerId,
    eligible: blockers.size === 0,
    blockers: [...blockers],
    bufferedEtaSeconds: fit ? fit.bufferedEtaMinutes * 60 : null,
    preliminary: true
  };
}

export interface NightSlotSelection {
  /** The one chosen candidate per printer (highest priority, then longest buffered ETA). */
  chosen: NightEvaluation[];
  /** Eligible candidates that lost their printer's single night slot to another task. */
  rejected: { taskId: string; printerId: string; reason: string }[];
}

/**
 * Enforces "at most one unattended print per printer per night": from the
 * eligible candidates, keeps the strongest per printer and rejects the rest with
 * a clear reason. Selection is deterministic — priority desc, then longer buffered
 * ETA (a longer print benefits most from the unattended slot), then task id.
 *
 * One slot per printer and one printer per task in this report only.
 * No reservation, dispatch or deferred work is created.
 */
export function selectNightSlots(results: NightEvaluation[]): NightSlotSelection {
  const eligible = results.filter((r) => r.eligible).sort((a, b) =>
    b.priority - a.priority ||
    (b.bufferedEtaSeconds ?? 0) - (a.bufferedEtaSeconds ?? 0) ||
    a.taskId.localeCompare(b.taskId) || a.printerId.localeCompare(b.printerId)
  );
  const chosen: NightEvaluation[] = [];
  const rejected: { taskId: string; printerId: string; reason: string }[] = [];
  const placed = new Set<string>();
  const occupied = new Set<string>();
  for (const candidate of eligible) {
    const { taskId, printerId } = candidate;
    if (placed.has(taskId) || occupied.has(printerId)) {
      rejected.push({ taskId, printerId, reason: occupied.has(printerId)
        ? "ночной слот принтера занят другим заданием (одна печать на принтер за ночь)"
        : "задание уже учтено на другом принтере" });
      continue;
    }
    chosen.push(candidate);
    placed.add(taskId);
    occupied.add(printerId);
  }
  return { chosen, rejected };
}
