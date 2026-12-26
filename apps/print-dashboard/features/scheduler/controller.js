/* ═══════════════════════════════════════════════════════════════
   Раздел «Планировщик печати» — controller. Ручная очередь и планирование
   через новую SQLite-модель (/api/print/scheduler). Честно показывает:
   очередь заданий с приоритетом/дедлайном/notBefore/предпочтением
   день-ночь и закреплением принтера; матрицу совместимости
   task × printer (совместимо / проверить / заблокировано) с причинами;
   черновик плана с таймлайном по принтерам, объяснением рекомендаций
   (почему принтер, альтернативы, из чего сложился score, warnings),
   подтверждение плана и пересчёт (новая ревизия-черновик); отдельный
   блок ночных кандидатов. Никаких команд запуска принтера здесь нет.
   Разметка — view.js; снапшоты форм (optimistic locking) — editSnapshot.js.
   ═══════════════════════════════════════════════════════════════ */

import { apiGet, apiPost } from "../../api.js";
import { createInflightGuard } from "../../shared/inflight.js";
import { createPoller } from "../../shared/polling.js";
import { isSectionVisible, subscribePrintChanges } from "../../shared/changes.js";
import { inputToIso } from "../../shared/format.js";
import { $, esc, toast } from "../../util.js";
import { createSnapshot, isSnapshotStale, paramsPayload } from "./editSnapshot.js";
import { icon } from "../../shared/icons.js";
import { startNewPrintFrom } from "../newprint/controller.js";
import {
  addTaskHtml,
  compatibilityHtml,
  errorBanner,
  lastBedAge,
  nightHtml,
  operationsHtml,
  planHtml,
  queueHtml
} from "./view.js";

const POLL_MS = 8000;

const state = {
  queue: [],
  matrix: { printers: [], rows: [] },
  plans: [],
  plan: null,
  night: null,
  /* Какие строки матрицы совместимости раскрыты. Живёт в состоянии раздела, а
     не в DOM: опрос перерисовывает разметку каждые 8 с, и раскрытая строка
     иначе схлопывалась бы прямо во время чтения. */
  expandedMatrix: new Set(),
  comparisons: new Set(),
  loaded: false,
  /* Ошибка последнего опроса — показывается ОТДЕЛЬНО от данных (баннер), а не
     затирает уже загруженное. Сбрасывается следующим успешным опросом. */
  error: null
};
let wired = false;
let readLaunch;
let previousInputs;
/* Защита мутаций: повторное нажатие с тем же ключом игнорируется, пока
   предыдущая операция ещё в полёте (см. shared/inflight.js). */
const mutations = createInflightGuard();
/**
 * Immutable per-form edit snapshots, keyed by task id, taken when the operator
 * OPENS a form. Submits read `expectedVersion` from here — never from the
 * poll-refreshed `state` — so stale data can only produce an honest 409.
 */
const editSnapshots = new Map();

/* Единый поллер: single-flight + latest-only + отмена + чистый стоп. Следующий
   опрос планируется ПОСЛЕ завершения предыдущего (пересечения исключены), а
   устаревший ответ, пришедший позже нового, отбрасывается и не трогает UI. */
const poller = createPoller({
  run: (signal) => isSectionVisible("scheduler") ? fetchAll(signal) : Promise.resolve(null),
  apply: (out) => { if (out) applyAll(out); },
  onError: (err) => onLoadError(err),
  intervalMs: POLL_MS,
  immediate: true
});

export function setupScheduler(readiness) {
  readLaunch = readiness;
  previousInputs = null;
  const body = $("#scheduler-body");
  if (!body) return;
  body.innerHTML = `<div class="slice-loading">Загрузка планировщика…</div>`;
  if (!wired) {
    wireDelegates();
    subscribePrintChanges(["tasks", "printers", "operations", "slicing"], () => {
      if (isSectionVisible("scheduler")) void poller.refresh();
    });
    document.addEventListener("work-section-open", (e) => {
      if (e.detail?.id === "scheduler") void poller.refresh();
    });
    // Уход со страницы должен снять таймер и оборвать активный запрос.
    window.addEventListener("pagehide", () => poller.stop());
    window.addEventListener("pageshow", (e) => { if (e.persisted) poller.start(); });
    // Удаление файла в разделе загрузок могло отменить задание ЗДЕСЬ (каскад).
    // Перечитываем сразу, чтобы очередь не показывала строку, которой уже нет,
    // до следующего фонового опроса.
    document.addEventListener("artifact-deleted", (e) => {
      if (e.detail?.cancelledTasks?.length) poller.refresh();
    });
    wired = true;
  }
  poller.start();
}

/*
 * Собирает состояние раздела за один цикл. Ключевое отличие от прежней логики:
 * при частичном отказе НЕ подставляется пустой массив — сбойный источник просто
 * отсутствует в результате (undefined), и applyAll сохраняет прежнее значение.
 * Полный отказ (ни одного полезного ответа) пробрасывается как ошибка → onError.
 * Отмена (вытеснение/стоп) пробрасывается, чтобы поллер её тихо проглотил.
 */
async function fetchAll(signal) {
  const settled = await Promise.allSettled([
    apiGet("/api/print/scheduler/queue", { signal }),
    apiGet("/api/print/scheduler/compatibility", { signal }),
    apiGet("/api/print/scheduler/plans", { signal }),
    apiGet("/api/print/scheduler/night", { signal })
  ]);
  for (const r of settled) {
    if (r.status === "rejected" && r.reason?.name === "AbortError") throw r.reason;
  }
  const [queueR, matrixR, plansR, nightR] = settled;
  const out = { errors: [] };
  if (queueR.status === "fulfilled") out.queue = queueR.value.queue || [];
  else out.errors.push(queueR.reason);
  if (matrixR.status === "fulfilled") out.matrix = { printers: matrixR.value.printers || [], rows: matrixR.value.rows || [], operations: matrixR.value.operations || [] };
  else out.errors.push(matrixR.reason);
  if (plansR.status === "fulfilled") out.plans = plansR.value.plans || [];
  else out.errors.push(plansR.reason);
  // night может законно быть null (нет ночного окна) — это НЕ ошибка.
  if (nightR.status === "fulfilled") out.night = nightR.value ?? null;
  else out.errors.push(nightR.reason);

  // Freshest live plan — детали только если список планов удалось получить.
  if (out.plans !== undefined) {
    const latest = pickLatestPlan(out.plans);
    const active = out.plans.find((p) => p.state === "ACTIVE" && p.id !== latest?.id);
    const detail = async (plan) => {
      if (!plan) return null;
      try {
        const data = await apiGet(`/api/print/scheduler/plans/${encodeURIComponent(plan.id)}`, { signal });
        return data.plan?.id === plan.id && data.plan.state === plan.state ? data : null;
      } catch (err) {
        if (err?.name === "AbortError") throw err;
        out.errors.push(err);
        return null;
      }
    };
    [out.plan, out.activePlan] = await Promise.all([detail(latest), detail(active)]);
  }

  const gotAnything =
    out.queue !== undefined || out.matrix !== undefined || out.plans !== undefined || out.night !== undefined;
  if (!gotAnything) throw out.errors[0] || new Error("Backend недоступен");
  return out;
}

/**
 * Чистое слияние: отсутствующий (сбойный) источник сохраняет прежнее значение,
 * успешный — заменяет. Ошибка живёт отдельным полем и сбрасывается при успехе.
 * Вынесено ради юнит-теста (частичная ошибка не затирает последние данные).
 */
export function mergeSchedulerState(prev, out) {
  return {
    queue: out.queue !== undefined ? out.queue : prev.queue,
    matrix: out.matrix !== undefined ? out.matrix : prev.matrix,
    plans: out.plans !== undefined ? out.plans : prev.plans,
    plan: "plan" in out ? out.plan : prev.plan,
    activePlan: "activePlan" in out ? out.activePlan : prev.activePlan,
    night: out.night !== undefined ? out.night : prev.night,
    loaded: true,
    error: out.errors && out.errors.length ? out.errors[0]?.message || "часть данных недоступна" : null
  };
}

function applyAll(out) {
  Object.assign(state, mergeSchedulerState(state, out));
  state.readiness = readLaunch?.();
  const ids = new Set(state.queue.map((r) => r.task.id));
  for (const store of [editSnapshots, state.comparisons, state.expandedMatrix]) {
    for (const key of store.keys()) if (!ids.has(key)) store.delete(key);
  }
  render();
}

function onLoadError(err) {
  const body = $("#scheduler-body");
  if (!body) return;
  if (!state.loaded) {
    // Ещё ничего не показывали — честный экран немоты backend.
    body.innerHTML = `<div class="slice-loading">Backend безмолвствует, Владыка — раздел вернётся, едва связь будет восстановлена.</div>`;
    return;
  }
  // Данные уже были — НЕ стираем их, показываем ошибку отдельным баннером.
  state.error = err?.message || "backend не отвечает";
  render();
}

/** Prefer a proposal. The confirmed plan is shown separately even if its date is later. */
function pickLatestPlan(plans) {
  return plans.filter((p) => p.state === "DRAFT").sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
    ?? plans.find((p) => p.state === "ACTIVE");
}

// Native details, the two comparison views and form snapshots are independent.
// Preserve controls by task ID, never by row index (the queue can move).
function render(force = false) {
  const body = $("#scheduler-body");
  if (!body) return;
  // Skip building the whole history and both comparisons on a quiet poll.
  // Local disclosure buttons already update the DOM. Relative bed ages can
  // change independently of the API, and a reason can change without a version.
  const inputs = JSON.stringify([
    state.queue, state.matrix, state.matrix.printers.map(lastBedAge), state.readiness,
    state.plan, state.activePlan, state.plans.find((p) => p.state === "ACTIVE"), state.night, state.error
  ]);
  if (!force && inputs === previousInputs) return;
  const html = [
    errorBanner(state),
    queueHtml(state),
    addTaskHtml(),
    state.matrix.rows.length > 1 ? `<details class="slice-fold" data-fold="matrix">
      <summary>Сравнить несколько заданий · ${state.matrix.rows.length}</summary>${compatibilityHtml(state)}</details>` : "",
    planHtml(state),
    operationsHtml(state),
    nightHtml(state)
  ].join("");
  const next = document.createElement("template");
  next.innerHTML = html;
  const tree = next.content;
  const { scrollX, scrollY } = window;
  const focused = body.contains(document.activeElement) ? document.activeElement : null;
  const action = focused?.dataset.schAction;
  const control = ["data-sch-action", "data-act", "data-goto"].find((key) => focused?.hasAttribute(key));
  const taskId = focused?.closest("[data-task]")?.dataset.task;
  const fold = focused?.closest("[data-fold]")?.dataset.fold;
  const matrix = body.querySelector(".sch-matrix-wrap");
  const scrollLeft = matrix?.scrollLeft;
  for (const item of body.querySelectorAll("details[open][data-fold]")) {
    const target = tree.querySelector(`[data-fold="${CSS.escape(item.dataset.fold)}"]`);
    if (target) target.open = true;
  }
  const add = body.querySelector('[data-sch-form="add"]');
  if (add) tree.querySelector('[data-sch-form="add"]').replaceWith(add);
  for (const id of editSnapshots.keys()) {
    const row = `.sch-row[data-task="${CSS.escape(id)}"]`;
    const editor = body.querySelector(row + " .sch-edit");
    const target = tree.querySelector(row);
    if (!editor || !target) continue;
    target.querySelector(".sch-edit").replaceWith(editor);
    target.querySelectorAll('[data-sch-action="toggle-edit"]').forEach((btn) => btn.setAttribute("aria-expanded", "true"));
  }
  body.replaceChildren(tree);
  previousInputs = inputs;
  markStaleForms();
  if (focused) {
    let target = focused.isConnected ? focused : null;
    if (!target && focused.matches("summary") && fold) {
      target = body.querySelector(`[data-fold="${CSS.escape(fold)}"] > summary`);
    } else if (!target && action === "cell") {
      target = body.querySelector(`[data-mx-row="${CSS.escape(taskId)}"] [data-printer="${CSS.escape(focused.closest("td").dataset.printer)}"] button`);
    } else if (!target && control) {
      const row = taskId ? `.sch-row[data-task="${CSS.escape(taskId)}"] ` : "";
      const scope = fold ? `[data-fold="${CSS.escape(fold)}"] ` : row;
      target = body.querySelector(`${scope}[${control}="${CSS.escape(focused.getAttribute(control))}"]`);
    }
    target?.focus({ preventScroll: true });
  }
  if (scrollLeft) body.querySelector(".sch-matrix-wrap")?.scrollTo(scrollLeft, 0);
  window.scrollTo({ left: scrollX, top: scrollY, behavior: "instant" });
}

/* ── Действия (делегированные) ──────────────────────────────── */

function wireDelegates() {
  // A separate job must never inherit another file from sessionStorage.
  $("#scheduler-body").addEventListener("click", (e) => {
    if (e.target.closest('.sch-row [data-goto="newprint"], .mx-detail [data-goto="newprint"]')) {
      startNewPrintFrom({});
    }
  });
  document.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-sch-action]");
    if (!btn || btn.disabled) return;
    const action = btn.dataset.schAction;
    if (!action) return;
    e.preventDefault();
    const id = btn.dataset.id;
    const rowEl = btn.closest("[data-task]");
    const taskId = rowEl?.dataset.task;

    if (action === "cell") {
      // Раскрытие «задание × принтеры»: подробности причин недоступности.
      const key = btn.dataset.task;
      if (!key) return;
      if (state.expandedMatrix.has(key)) state.expandedMatrix.delete(key);
      else state.expandedMatrix.add(key);
      const detail = $("#scheduler-body")?.querySelector(`[data-detail="${CSS.escape(key)}"]`);
      if (detail) detail.hidden = !state.expandedMatrix.has(key);
      // aria-expanded держим на всех ячейках этой строки: раскрывается строка.
      $("#scheduler-body")
        ?.querySelectorAll(`[data-mx-row="${CSS.escape(key)}"] .mx-cell`)
        .forEach((c) => c.setAttribute("aria-expanded", String(state.expandedMatrix.has(key))));
      return;
    }

    if (action === "compare") {
      const compare = rowEl.querySelector(".sch-comparison");
      compare.hidden = !compare.hidden;
      if (compare.hidden) state.comparisons.delete(taskId);
      else state.comparisons.add(taskId);
      btn.setAttribute("aria-expanded", String(!compare.hidden));
    } else if (action === "toggle-edit") {
      const form = rowEl?.querySelector('[data-sch-form="params"]');
      if (form) {
        form.hidden = !form.hidden;
        rowEl.querySelectorAll('[data-sch-action="toggle-edit"]').forEach((b) => b.setAttribute("aria-expanded", String(!form.hidden)));
        if (!form.hidden && taskId) {
          // Opening the editor freezes the edit snapshot for this task.
          // Polling may have advanced state while another form kept this DOM open.
          editSnapshots.set(taskId, createSnapshot({
            id: taskId, version: Number(form.dataset.taskVersion), pinnedPrinterId: form.dataset.pin || null
          }));
        } else if (form.hidden && taskId) {
          editSnapshots.delete(taskId);
          render(true);
        }
      }
    } else if (action === "reload-form") {
      editSnapshots.delete(taskId);
      render(true);
    } else if (action === "up" || action === "down") {
      void moveTask(taskId, action, btn);
    } else if (action === "build-plan") {
      void run("build-plan", () => apiPost("/api/print/scheduler/plans", {}), "Черновик плана выстроен и ожидает вашего суда", btn);
    } else if (action === "recompute-all") {
      // Единственная команда пересчёта рекомендаций: пересчитывает живой план
      // (или строит первый). Ничего не загружает и не запускает.
      void run(
        "recompute-all",
        () => apiPost("/api/print/scheduler/recompute", { trigger: "manual" }),
        "Рекомендации пересчитаны — это ещё не подтверждённый план",
        btn
      );
    } else if (action === "recompute") {
      void run(`recompute:${id}`, () => apiPost(`/api/print/scheduler/plans/${id}/recompute`, { trigger: "manual" }), "План пересчитан заново (новая ревизия)", btn);
    } else if (action === "confirm") {
      // Ручное подтверждение рекомендации. Оно НЕ загружает файлы, не резервирует
      // стол и не запускает принтер — только переводит черновик в план записи.
      const expectedVersion = Number(btn.dataset.version);
      void run(`confirm:${id}`, () => apiPost(`/api/print/scheduler/plans/${id}/confirm`, { expectedVersion }),
        "План подтверждён, Владыка. Печать не запущена.", btn);
    }
  });

  document.addEventListener("submit", (e) => {
    const form = e.target.closest("[data-sch-form]");
    if (!form) return;
    e.preventDefault();
    const kind = form.dataset.schForm;
    const submitBtn = form.querySelector('button[type="submit"]');
    if (kind === "add") {
      const d = Object.fromEntries(new FormData(form).entries());
      const payload = { title: d.title };
      if (d.material) payload.material = d.material;
      if (d.priority) payload.priority = Number(d.priority);
      if (d.deadline) payload.deadline = inputToIso(d.deadline);
      void run("add-task", async () => { await apiPost("/api/print/scheduler/queue", payload); form.reset(); }, "Задание принято в очередь — я позабочусь о нём, Владыка", submitBtn);
    } else if (kind === "params") {
      const rowEl = form.closest("[data-task]");
      const taskId = rowEl?.dataset.task;
      const d = Object.fromEntries(new FormData(form).entries());
      void saveParams(taskId, form, d, submitBtn);
    }
  });
}

async function saveParams(taskId, form, d, submitBtn) {
  // In-flight guard по ключу задания: двойное нажатие «Сохранить» не отправит
  // вторую одинаковую мутацию, пока первая ещё в полёте.
  const { skipped } = await mutations.run(`params:${taskId}`, async () => {
    if (submitBtn) submitBtn.disabled = true;
    // Everything the submit asserts — above all `expectedVersion` — comes from
    // the snapshot frozen when the form OPENED, never from the poll-refreshed
    // state. Stale data therefore reaches the server with the OLD version and
    // gets an honest 409 instead of silently clobbering a newer edit.
    const snapshot = editSnapshots.get(taskId) ?? null;
    const payload = paramsPayload(snapshot, {
      pin: d.pin,
      priority: d.priority,
      dayNightPreference: d.dayNightPreference,
      notBefore: d.notBefore ? inputToIso(d.notBefore) : null,
      deadline: d.deadline ? inputToIso(d.deadline) : null,
      unattendedAllowed: form.querySelector('[name="unattended"]').checked
    });
    try {
      await apiPost(`/api/print/scheduler/tasks/${taskId}/params`, payload);
      editSnapshots.delete(taskId);
      previousInputs = null;
      toast("Параметры сохранены в точности, как вы повелели", "toast-ok");
    } catch (err) {
      const conflict = err.code === "VERSION_CONFLICT";
      toast(
        esc(conflict
          ? "Владыка, задание изменили в другом окне — я перечитала форму; соблаговолите проверить и сохранить заново"
          : `Простите, Владыка — сохранить не удалось: ${err.message || "причина неизвестна"}`),
        "toast-danger"
      );
      if (conflict) {
        editSnapshots.delete(taskId);
        previousInputs = null;
      }
    } finally {
      // Кнопка обязательно возвращается в рабочее состояние — в т.ч. при ошибке.
      if (submitBtn) submitBtn.disabled = false;
    }
  });
  // Внеочередное обновление раздела — но не для проигнорированного дубля.
  if (!skipped) poller.refresh();
}

/**
 * Marks every open params form whose task moved on the server since its
 * snapshot: a visible banner + the honest promise that saving will conflict.
 * The form's own values and snapshot are NOT touched.
 */
function markStaleForms() {
  const body = $("#scheduler-body");
  if (!body) return;
  for (const form of body.querySelectorAll('[data-sch-form="params"]:not([hidden])')) {
    const rowEl = form.closest("[data-task]");
    const taskId = rowEl?.dataset.task;
    if (!taskId) continue;
    const snapshot = editSnapshots.get(taskId);
    const current = state.queue.find((r) => r.task.id === taskId)?.task ?? null;
    const stale = isSnapshotStale(snapshot, current);
    let banner = form.querySelector(".sch-stale");
    if (stale && !banner) {
      banner = document.createElement("div");
      banner.className = "sch-stale slice-warn";
      banner.innerHTML =
        `${icon("warn")} Владыка, задание изменили в другом окне — эта форма устарела, и сохранение честно вернёт конфликт. ` +
        `<button type="button" class="btn btn-sm" data-sch-action="reload-form">Перечитать</button>`;
      form.prepend(banner);
    } else if (!stale && banner) {
      banner.remove();
    }
  }
}

async function moveTask(taskId, dir, btn) {
  const idx = state.queue.findIndex((r) => r.task.id === taskId);
  if (idx < 0) return;
  const row = state.queue[idx];
  const neighbourIdx = dir === "up" ? idx - 1 : idx + 1;
  const neighbour = state.queue[neighbourIdx];
  if (!neighbour) return;
  // Move past the neighbour: server re-sorts by position.
  const position = dir === "up" ? neighbour.entry.position - 1 : neighbour.entry.position + 1;
  await run(
    `reorder:${taskId}`,
    () => apiPost(`/api/print/scheduler/tasks/${taskId}/reorder`, {
      position,
      expectedVersion: row.entry.version
    }),
    "Порядок в очереди перестроен, Владыка",
    btn
  );
}

/**
 * Единый исполнитель мутации: in-flight guard по ключу (двойное нажатие не
 * порождает вторую одинаковую мутацию), блокировка кнопки на время операции с
 * гарантированным возвратом в finally, разумный таймаут наследуется от apiPost.
 */
async function run(key, fn, okMsg, btn) {
  const { skipped } = await mutations.run(key, async () => {
    if (btn) btn.disabled = true;
    try {
      await fn();
      toast(okMsg, "toast-ok");
    } catch (err) {
      toast(`Простите, Владыка — приказ не исполнен: ${esc(err.message || "причина неизвестна")}`, "toast-danger");
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  if (!skipped) poller.refresh();
}
