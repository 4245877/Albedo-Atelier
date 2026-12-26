import assert from "node:assert/strict";
import { test } from "node:test";
import { taskModalHtml } from "../features/task/view.js";
import { queueHtml, addTaskHtml } from "../features/scheduler/view.js";
import { queueJobStatus } from "../render/sections.js";

const task = { id: "manual", state: "QUEUED", title: "Cable.gcode", version: 1 };
const detail = { task, analyses: [], sliceVariants: [] };

test("the hall keeps other restrictions below the missing file reason", () => {
  const summary = "К заданию не прикреплён файл";
  const reason = "Задание отложено";
  const status = queueJobStatus({ reason }, { state: "blocked", summary, primaryProblem: { code: "NO_FILE" } });
  assert.equal(status.reason, summary);
  assert.equal(status.detail, reason);
  assert.equal(status.blocked, true);
});

test("queue and card send the operator to a separate job for a missing file", () => {
  const row = { ...detail, entry: { version: 1 }, fileInfo: { kind: "missing" } };
  for (const html of [queueHtml({ queue: [row], matrix: { printers: [] } }), taskModalHtml(row, null)]) {
    assert.match(html, /К заданию не прикреплён файл/);
    assert.match(html, /отдельное задание/);
    assert.match(html, /data-goto="newprint"/);
    assert.doesNotMatch(html, /исполнимый|нарез|без ограничений|Слайсинг/);
  }
  assert.match(addTaskHtml(), /без файла/);
});

test("empty variant lists say nothing about executability", () => {
  const card = (kind) => taskModalHtml({
    ...detail, artifact: kind === "device" ? null : { name: "Cable.gcode" },
    fileInfo: { kind, path: "job/cable.gcode" }
  });
  assert.match(card("model"), /Модель ещё не нарезана/);
  assert.match(card("executable"), /Готовый G-code/);
  assert.match(card("device"), /job\/cable.gcode/);
  for (const kind of ["device", "unverified"]) {
    assert.doesNotMatch(card(kind), /Готовый G-code|Модель ещё не нарезана|нет файла/);
  }
});
