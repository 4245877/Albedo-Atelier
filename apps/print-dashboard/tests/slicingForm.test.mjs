import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildCreateSetPayload,
  changeSelection,
  createSetBlockReason,
  distinctClasses,
  nextPollMs,
  targetOptions
} from "../features/slicing/formModel.js";
import { newSliceHtml, runtimeHtml } from "../features/slicing/view.js";

/*
 * The "Новый набор" target logic (P0-#3 + friends): the form must offer BOTH server
 * target models — a concrete printer OR a class of interchangeable printers — and
 * submit exactly one, refusing to submit with no target. These pure helpers back
 * that DOM behaviour, so they are unit-tested here (no browser needed).
 */

const COVERAGE = [
  { printerId: "creality-k2", printerName: "K2", printerClass: "k2-farm", hasActiveProfile: true },
  { printerId: "creality-k2-b", printerName: "K2 #2", printerClass: "k2-farm", hasActiveProfile: true },
  { printerId: "ender3", printerName: "Ender 3", printerClass: null, hasActiveProfile: false }
];

test("distinctClasses dedupes, trims and drops empty/null classes", () => {
  assert.deepEqual(distinctClasses(COVERAGE), ["k2-farm"]);
  assert.deepEqual(
    distinctClasses([{ printerClass: " a " }, { printerClass: "a" }, { printerClass: "" }, { printerClass: null }, {}]),
    ["a"]
  );
  assert.deepEqual(distinctClasses([]), []);
  assert.deepEqual(distinctClasses(undefined), []);
});

test("targetOptions exposes the concrete printers and the distinct classes", () => {
  const { printers, classes } = targetOptions(COVERAGE);
  assert.equal(printers.length, 3);
  assert.deepEqual(classes, ["k2-farm"]);
});

test("createSetBlockReason blocks when there are no printers at all", () => {
  const reason = createSetBlockReason([], []);
  assert.match(reason ?? "", /Нет доступных принтеров/);
  assert.match(createSetBlockReason(undefined, []) ?? "", /Нет доступных принтеров/);
});

test("createSetBlockReason blocks when active profiles are missing", () => {
  const reason = createSetBlockReason(COVERAGE, ["принтер", "филамент"]);
  assert.match(reason ?? "", /Нет активных профилей/);
  assert.match(reason ?? "", /принтер, филамент/);
});

test("createSetBlockReason returns null when a set can be created", () => {
  assert.equal(createSetBlockReason(COVERAGE, []), null);
});

test("buildCreateSetPayload (printer): sends exactly the printer target", () => {
  const data = { name: " K2 · PETG ", machine: "m1", process: "p1", filament: "f1", printer: "creality-k2", printerClass: "k2-farm" };
  const built = buildCreateSetPayload(data, "printer");
  assert.equal(built.ok, true);
  assert.equal(built.payload.name, "K2 · PETG"); // trimmed
  assert.equal(built.payload.printer, "creality-k2");
  assert.ok(!("printerClass" in built.payload), "the class field is NOT sent for a printer target");
  assert.deepEqual(
    { machine: built.payload.machine, process: built.payload.process, filament: built.payload.filament },
    { machine: "m1", process: "p1", filament: "f1" }
  );
});

test("buildCreateSetPayload (class): sends exactly the class target", () => {
  const data = { name: "K2 class", machine: "m1", process: "p1", filament: "f1", printer: "creality-k2", printerClass: "k2-farm" };
  const built = buildCreateSetPayload(data, "class");
  assert.equal(built.ok, true);
  assert.equal(built.payload.printerClass, "k2-farm");
  assert.ok(!("printer" in built.payload), "the concrete printer is NOT sent for a class target");
});

test("buildCreateSetPayload refuses to submit without a chosen target", () => {
  const base = { name: "x", machine: "m1", process: "p1", filament: "f1" };
  const noPrinter = buildCreateSetPayload({ ...base, printer: "" }, "printer");
  assert.equal(noPrinter.ok, false);
  assert.match(noPrinter.error, /принтер/i);

  const noClass = buildCreateSetPayload({ ...base, printerClass: "  " }, "class");
  assert.equal(noClass.ok, false);
  assert.match(noClass.error, /класс/i);
});

test("nextPollMs is fast while busy or on errors, and idle otherwise (but never off)", () => {
  const cadence = { fast: 4000, idle: 20000 };
  assert.equal(nextPollMs({ busyVariants: true, hasErrors: false }, cadence), 4000);
  assert.equal(nextPollMs({ busyVariants: false, hasErrors: true }, cadence), 4000);
  assert.equal(nextPollMs({ busyVariants: false, hasErrors: false }, cadence), 20000);
});

const model = {
  artifact: { id: "second", name: "part.stl" },
  analysis: { state: "ready", verdict: "needs_preparation" },
  status: { next: { kind: "slice" } }
};
const printer = { ...COVERAGE[0], jobsSupported: true, online: false, hasAnyProfile: true };
const state = {
  selection: { artifactId: "second", printerId: printer.printerId, setId: "set", variantId: "v" },
  items: [model], variants: [], errors: [],
  sets: [{ id: "set", name: "K2", approved: true, printerId: printer.printerId }],
  runtime: { coverage: [printer], runtime: { available: true } }
};

test("only a changed selection discards the current result, keeping a compatible set", () => {
  assert.deepEqual(changeSelection(state, { artifactId: "second" }), state.selection);
  const another = { ...model, artifact: { ...model.artifact, id: "first" } };
  const changed = changeSelection({ ...state, items: [model, another] }, { artifactId: "first" });
  assert.equal(changed.setId, "set");
  assert.equal(changed.variantId, null);
  assert.equal(changeSelection(state, { printerId: "other" }).setId, null);
});

test("file prerequisites point to the selected upload and replace the slicing or queue action", () => {
  for (const kind of ["confirm_scale", "select_plate", "confirm_review"]) {
    const next = { kind, label: "Нужное действие", explanation: "Причина сервера" };
    const item = { ...model, status: { next, executable: kind === "confirm_review" } };
    const html = newSliceHtml({ ...state, items: [item] });
    assert.match(html, /Причина сервера/);
    assert.match(html, /data-goto="uploads" data-artifact-id="second">Нужное действие/);
    assert.doesNotMatch(html, /type="submit"|data-slice-action="enqueue"/);
  }
});

test("an unavailable slicer blocks models only, monitoring needs no profile", () => {
  const runtime = {
    runtime: { available: false, error: "Нет среды" },
    coverage: [printer, { printerId: "x", printerName: "Kobra X", jobsSupported: false }]
  };
  const html = newSliceHtml({ ...state, runtime });
  assert.match(html, /Нет среды/);
  assert.match(html, /type="submit"[^>]*disabled/);
  assert.doesNotMatch(html, /Kobra X/);
  const ready = { ...model, status: { executable: true, next: { kind: "enqueue", taskId: "task" } } };
  const direct = newSliceHtml({ ...state, items: [ready], runtime });
  assert.match(direct, /data-slice-action="enqueue">Добавить в очередь/);
  assert.doesNotMatch(direct, /Нарезать|Нет среды|profileSetId/);
  const diagnostics = runtimeHtml({ runtime });
  assert.match(diagnostics, /Только наблюдение, профиль не требуется · Kobra X/);
  assert.doesNotMatch(diagnostics, /Нет профиля принтера/);
});
