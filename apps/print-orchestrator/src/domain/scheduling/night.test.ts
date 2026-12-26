import assert from "node:assert/strict";
import { test } from "node:test";

import { evaluateNightGate, selectNightSlots, type NightGateInput } from "./night";
import { REASON, reason } from "../dispatch/reasons";
import { evaluateNightWindowFit } from "./nightWindow";

const config = "21:30 – 07:30";
const nightWindowFit = evaluateNightWindowFit({
  window: config, now: new Date("2026-11-01T22:00:00Z"), timeZone: "UTC", etaMinutes: 60, safetyBufferRatio: 0.2
});

function gate(over: Partial<NightGateInput> = {}): NightGateInput {
  return {
    taskId: "t1", printerId: "p1", priority: 0, materialSufficient: true,
    preflight: { reasons: [], nightWindowFit }, ...over
  };
}

test("a ready executable needs no extra slice and uses the dispatch buffer exactly once", () => {
  const r = evaluateNightGate(gate(), config);
  assert.equal(r.eligible, true);
  assert.equal(r.bufferedEtaSeconds, 4320);
  assert.equal(r.preliminary, true);
});

for (const code of [REASON.UNATTENDED_NOT_ALLOWED, REASON.BED_NOT_CLEAR, REASON.TELEMETRY_STALE,
  REASON.PROFILE_SET_NOT_APPROVED, REASON.SLICE_VARIANT_MISSING, REASON.ANALYSIS_FAILED, REASON.UNKNOWN_ETA]) {
  test(`the forecast honours dispatch blocker ${code}`, () => {
    const r = evaluateNightGate(gate({ preflight: {
      reasons: [reason(code, "blocker", code)], nightWindowFit: code === REASON.UNKNOWN_ETA ? null : nightWindowFit
    } }), config);
    assert.equal(r.eligible, false);
    assert.deepEqual(r.blockers, [code]);
    if (code === REASON.UNKNOWN_ETA) assert.equal(r.bufferedEtaSeconds, null);
  });
}

test("a forecast needs enough known material even when launch preflight passed", () => {
  for (const materialSufficient of [null, false]) {
    assert.equal(evaluateNightGate(gate({ materialSufficient }), config).eligible, false);
  }
});

test("selectNightSlots keeps exactly one candidate per printer and rejects the rest", () => {
  const inputs = [
    gate({ taskId: "a", printerId: "p1", priority: 1 }),
    gate({ taskId: "b", printerId: "p1", priority: 9 }),
    gate({ taskId: "c", printerId: "p2", priority: 3 })
  ];
  const results = inputs.map((g) => evaluateNightGate(g, config));
  const { chosen, rejected } = selectNightSlots(results);
  assert.equal(chosen.length, 2); // one per printer
  const p1 = chosen.find((c) => c.printerId === "p1")!;
  assert.equal(p1.taskId, "b"); // highest priority wins the single slot
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].taskId, "a");
  assert.match(rejected[0].reason, /одна печать на принтер/);
});
