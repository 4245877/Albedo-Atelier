import assert from "node:assert/strict";
import { test } from "node:test";

import { planHtml, nightHtml, queueHtml, operationsHtml } from "../features/scheduler/view.js";

/*
 * Разметка раздела рекомендаций (features/scheduler/view.js).
 *
 * Проверяем ровно то, что оператор обязан увидеть и не имеет права спутать:
 * ручные паузы показаны отдельными отрезками, а не молчаливым пробелом;
 * замороженная часть отличима от перестраиваемой; непоставленные задания
 * несут стабильный код; приблизительная оценка помечена как оценка; и на
 * панели есть обе кнопки — «Пересчитать рекомендации» и ручное подтверждение.
 */

const T0 = Date.parse("2026-07-28T00:00:00.000Z"); // 03:00 MSK — печать закончилась
const T8 = Date.parse("2026-07-28T05:00:00.000Z"); // 08:00 MSK — оператор проснулся
const MIN = 60_000;

function state(over = {}) {
  return {
    queue: [],
    matrix: { printers: [{ id: "p1", name: "P1" }], rows: [] },
    plans: [],
    night: null,
    loaded: true,
    error: null,
    plan: {
      plan: {
        id: "plan_1",
        state: "DRAFT",
        version: 4,
        revision: 2,
        confirmedAt: null
      },
      generatedAt: "2026-07-28T00:00:00.000Z",
      frozenUntil: null,
      staleness: { stale: false, reason: null, supersededByPlanId: null },
      assignments: [],
      frozen: [],
      unplaced: [],
      timeline: [
        {
          printerId: "p1",
          name: "P1",
          releaseCode: "AWAITING_OPERATOR",
          releaseReason: "принтер занят до выполнения операции «снятие готовой модели» оператором",
          releaseAtMs: T8 + 5 * MIN,
          waitingForOperator: true,
          segments: [
            { kind: "operator_wait", startMs: T0, endMs: T8, label: "ожидание оператора" },
            {
              kind: "operation",
              startMs: T8,
              endMs: T8 + 5 * MIN,
              label: "снятие готовой модели",
              operationId: "op1"
            },
            { kind: "planned_print", startMs: T8 + 5 * MIN, endMs: T8 + 65 * MIN, label: "Кронштейн", taskId: "t1" }
          ]
        }
      ],
      ...over
    }
  };
}

test("ручная пауза показана отдельным отрезком, а не молчаливым пробелом", () => {
  const html = planHtml(state());
  assert.match(html, /ожидание оператора/);
  assert.match(html, /снятие готовой модели/);
  assert.match(html, /sch-seg-wait/, "простой имеет собственный класс на линии принтера");
  assert.match(html, /sch-seg-op/, "как и ручная операция");
  assert.match(html, /вынужденный простой/, "легенда называет его вынужденным простоем");
});

test("неизвестное время освобождения показывается как неизвестное, а не как «сейчас»", () => {
  const html = planHtml(
    state({
      timeline: [
        {
          printerId: "p1",
          name: "P1",
          releaseCode: "RELEASE_UNKNOWN_DURATION",
          releaseReason: "не задана длительность операции",
          releaseAtMs: null,
          waitingForOperator: true,
          segments: [{ kind: "unknown", startMs: T0, endMs: null, label: "снятие — срок неизвестен" }]
        }
      ]
    })
  );
  assert.match(html, /время освобождения неизвестно/);
  assert.match(html, /конец неизвестен/);
  assert.doesNotMatch(html, /свободен с/, "ничего не обещаем");
});

test("замороженная и перестраиваемая части плана различимы", () => {
  const html = planHtml(
    state({
      frozenUntil: "2026-07-28T07:00:00.000Z",
      assignments: [
        {
          assignment: { taskId: "t2", printerId: "p1", binding: {} },
          task: { title: "Новое" },
          explanation: {
            printerId: "p1",
            reason: "свободен сейчас",
            startMs: T8,
            endMs: T8 + 60 * MIN,
            etaSeconds: 3600,
            etaConfidence: "exact",
            etaSource: "gcode_analysis",
            warnings: [],
            blockers: [],
            manualOperations: [],
            scoreBreakdown: [],
            alternatives: [],
            bedReleaseMs: null,
            bedReleaseEstimated: true,
            frozen: false
          }
        }
      ],
      frozen: [
        {
          assignment: { taskId: "t1", printerId: "p1", binding: {} },
          task: { title: "Подтверждённое" },
          explanation: { printerId: "p1", reason: "", frozen: true, warnings: [], blockers: [], manualOperations: [], scoreBreakdown: [], alternatives: [] }
        }
      ]
    })
  );
  assert.match(html, /заморожено до/);
  assert.match(html, /рекомендация/);
  assert.match(html, /sch-assign(?!-frozen)/);
});

test("непоставленные задания несут стабильный код и явно помеченную оценку", () => {
  const html = planHtml(
    state({
      unplaced: [
        {
          taskId: "t9",
          title: "Без ETA",
          code: "ETA_UNKNOWN",
          reason: "Длительность печати неизвестна",
          hint: {
            approximate: true,
            printerId: "p1",
            startMs: T8,
            endMs: T8 + 4 * 60 * MIN,
            note: "приблизительная оценка (4 ч, допущение планировщика) — не план"
          }
        }
      ]
    })
  );
  assert.match(html, /ETA_UNKNOWN/, "код показан как есть — по нему ищут и группируют");
  assert.match(html, /неизвестна длительность печати/);
  assert.match(html, /не план/, "оценка честно названа оценкой");
});

test("панель предлагает пересчёт и ручное подтверждение — и ничего, что запускает печать", () => {
  const html = planHtml(state({ canConfirm: true, frozen: [{ assignment: { taskId: "near", planId: "active" } }] }));
  assert.match(html, /Пересчитать рекомендации/);
  assert.match(html, /data-version="4"/);
  assert.match(html, /Подтвердить план вручную/);
  assert.doesNotMatch(html, /data-sch-action="(start|dispatch|upload)"/, "никаких команд запуска");
  // Пять понятий разделены явно, чтобы «подтверждено» не читалось как «печатает».
  assert.match(html, /Рекомендация ≠ подтверждённый план ≠ подготовленный файл ≠ разрешение DispatchEligibility ≠ фактический запуск/);
});

test("устаревший план помечен и до пересчёта подтверждать его не предлагается молча", () => {
  const html = planHtml(
    state({ staleness: { stale: true, reason: "есть более новая рекомендация (ревизия 3)", supersededByPlanId: "plan_2" } })
  );
  assert.match(html, /План устарел/);
  assert.match(html, /более новая рекомендация/);
  assert.doesNotMatch(html, /data-sch-action="confirm"/);
});

test("пустое предложение показано отдельно от действующего плана и не допускает подтверждения", () => {
  const html = planHtml({ ...state({ canConfirm: false }),
    plans: [{ state: "ACTIVE", revision: 1, confirmedAt: "2026-07-14T10:00:00Z" }] });
  assert.match(html, /Действующий план[\s\S]*14\.07[\s\S]*Предложение планировщика[\s\S]*28\.07/);
  assert.match(html, /Нет назначений и допустимых переносов/);
  assert.doesNotMatch(html, /data-sch-action="confirm"/);
  assert.match(html, /data-sch-action="recompute-all"/);
});

test("без плана видны номер, принтер и переход к текущей операции, приоритет остаётся в форме", () => {
  const s = state();
  const task = { id: "q", title: "Корпус", priority: 19, version: 1, state: "QUEUED", pinnedPrinterId: "p1", unattendedAllowed: true };
  s.queue = [{ task, entry: { position: 20, version: 3 }, fileInfo: { kind: "executable" } }];
  s.matrix.operations = ["previous", "current", "previous"].map((cycle, i) => ({
    cycle, printerId: "p1", label: "Снять деталь", type: "PART_REMOVAL", id: "op-" + i, blocking: i !== 2
  }));
  const html = queueHtml(s);
  assert.match(html, /sch-ord">1<.*[\s\S]*Закреплён · P1/);
  assert.match(html, /Разрешено без присмотра/);
  assert.match(html, /Снять деталь · блокируют запуск 2[\s\S]*data-goto="operations"/);
  assert.doesNotMatch(html.split("<form")[0], /приоритет|19|порядок =/i);
  assert.match(html, /«Не ранее»[\s\S]*при расчёте плана/);
  const ops = operationsHtml(s);
  assert.match(ops, /Текущий цикл · 1 · блокируют 1/);
  assert.match(ops, /Прошлые циклы · 2 · блокируют 1/);
  assert.match(ops, /op-0/);
  assert.match(ops, /op-2/);
});

test("при потере связи незавершённый запуск остаётся главным действием", () => {
  const s = state();
  s.matrix.printers[0].online = false;
  const task = { id: "q", title: "Корпус", version: 2, state: "DISPATCHING", pinnedPrinterId: "p1" };
  s.queue = [{ task, entry: { version: 2 }, run: { state: "UNKNOWN", startedAt: null } }];
  const html = queueHtml(s);
  assert.match(html, /Запуск не подтверждён[\s\S]*data-act="launch" data-task="q"/);
  assert.doesNotMatch(html, /data-goto="hardware"/);
});

test("неразмещённое видно до шкалы, старый снимок не выдаётся за открытые блокировки", () => {
  const html = planHtml(state({
    unplaced: [{ title: "Крышка", code: "PRINTER_RELEASE_UNKNOWN", reason: "Ожидается оператор" }],
    timeline: [{ printerId: "p1", releaseCode: "RELEASE_UNKNOWN_SCHEDULE",
      segments: Array.from({ length: 63 }, (_, i) => ({
        kind: "unknown", label: "Снять модель", operationId: "op-" + i, operationType: "PART_REMOVAL", endMs: null
      })) }]
  }));
  assert.ok(html.indexOf("Крышка") < html.indexOf("Шкала времени"));
  assert.match(html, /Первичная причина неизвестна/);
  assert.equal(html.match(/Снять модель/g).length, 1);
  assert.match(html, /63 в расчёте/);
  assert.equal(new Set(html.match(/op-\d+/g)).size, 63);
  assert.doesNotMatch(html, /нет расписания|блокируют запуск/);
});

test("ночная сводка считает задания, не пары, и отличает прогноз от старта", () => {
  const s = state();
  const one = { taskId: "q1", title: "Кронштейн", printerId: "p1" };
  s.night = { window: "21:30 – 07:30", safetyBufferRatio: 0.2,
    candidates: [{ ...one, bufferedEtaSeconds: 4320, canStartNow: false, startBlockers: ["Вне окна"] }],
    rejected: [{ ...one, printerId: "p2", reasons: ["Нет связи"] },
      ...["p1", "p2"].map((printerId) => ({ taskId: "q2", title: "Вставка", printerId, reasons: ["Нет файла"] }))] };
  const html = nightHtml(s);
  assert.match(html, /Ночной подбор · кандидатов 1 из 2/);
  for (const label of ["Кронштейн", "Вставка"]) assert.equal(html.split(label).length, 2);
  assert.match(html, /1 ч 12 м с запасом/);
  assert.match(html, /сейчас запуск не подтверждён/);
  assert.match(html, /Вне окна/);
  assert.match(html, /Нет связи/);
});
