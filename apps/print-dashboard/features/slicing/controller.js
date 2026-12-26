/* ═══════════════════════════════════════════════════════════════
   Раздел «Слайсинг и профили» — controller. Работа с пресетами OrcaSlicer
   и подготовка STL/3MF к печати через новую SQLite-модель (/api/print).
   Честно показывает: доступность OrcaSlicer runtime, статусы профилей
   (active/quarantined/invalid) с warnings/blockers, наборы профилей и
   их утверждение (утвердить набор с блокерами нельзя), запуск слайсинга
   и его результат (ETA OrcaSlicer, расход, габариты, выходной артефакт).
   Никаких фиктивных процентов и оценок: если runtime нет — виден blocker.
   Разметка панелей — view.js; чистая логика формы/опроса — formModel.js.
   ═══════════════════════════════════════════════════════════════ */

import { apiGet, apiPost } from "../../api.js";
import { openLaunchModal } from "../../render/modals.js";
import { $, toast, esc } from "../../util.js";
import { gotoSection } from "../../nav.js";
import { confirmAction } from "../../shared/dialog.js";
import { enqueueReadyFile, requestSlice, startNewPrintFrom } from "../newprint/controller.js";
import { sliceSource } from "../newprint/model.js";
import { buildCreateSetPayload, changeSelection, nextPollMs, slicingFlow } from "./formModel.js";
import { icon } from "../../shared/icons.js";
import { isSectionVisible, subscribePrintChanges } from "../../shared/changes.js";
import {
  createSetHtml,
  errorsHtml,
  executionHtml,
  newSliceHtml,
  profilesHtml,
  runtimeHtml,
  setsHtml,
  variantsHtml
} from "./view.js";

const POLL_MS = 4000;
// Даже когда работы нет, опрашиваем реже, но постоянно — чтобы правки другого
// оператора или фонового процесса не оставались невидимыми до следующего клика.
const IDLE_POLL_MS = 20000;

const state = {
  runtime: null,
  profiles: [],
  sets: [],
  variants: [],
  items: [],
  /* Sliced OUTPUT artifacts (with their analysis) — what «добавить в очередь» shows. */
  outputs: [],
  /* Tasks, so a promoted variant renders its queue state instead of the button. */
  tasks: [],
  /* Open assignments + their device-file state — the «Исполнение» panel. */
  assignments: [],
  selection: readSelection(),
  editor: {},
  preview: null,
  sliceError: null,
  loaded: false,
  errors: []
};
let pollTimer = null;
let wired = false;
/* Latest-only guard: каждый loadAll берёт номер; ответ применяется, только если он
   всё ещё самый свежий. Запоздавший опрос не перетирает более новый state. */
let loadSeq = 0;
let loadController = null;
/* Клиентский in-flight lock: пока идёт мутирующий POST, повторные клики/сабмиты
   игнорируются — двойная отправка не плодит дубли слайсов/наборов. */
let busy = false;

export function setupSlicing() {
  const body = $("#slicing-body");
  if (!body) return;
  body.innerHTML = `<div class="slice-loading">Загрузка профилей…</div>`;
  if (!wired) {
    wireDelegates();
    subscribePrintChanges(["artifacts", "slicing", "tasks", "printers"], () => {
      if (!busy && isSectionVisible("slicing")) void loadAll();
    });
    document.addEventListener("work-section-open", (e) => {
      if (e.detail?.id === "slicing") openSlicing();
    });
    window.addEventListener("pagehide", () => {
      clearTimeout(pollTimer);
      loadController?.abort();
      loadSeq++;
    });
    window.addEventListener("pageshow", (e) => { if (e.persisted) void loadAll(); });
    wired = true;
  }
  openSlicing();
}

async function loadAll({ full = false } = {}) {
  clearTimeout(pollTimer);
  pollTimer = null;
  loadController?.abort();
  loadController = new AbortController();
  const opts = { signal: loadController.signal };
  // allSettled, а не Promise.all с per-request .catch(() => пусто): падение одного
  // ресурса не должно выглядеть как «нет профилей / загрузите STL». Успешные
  // ресурсы обновляют state, упавшие — сохраняют последнее корректное значение и
  // попадают в state.errors (баннер + автоповтор через ensurePolling).
  const seq = ++loadSeq;
  const results = await Promise.allSettled([
    apiGet("/api/print/slicing/runtime", opts),
    apiGet("/api/print/slicing/profiles", opts),
    apiGet("/api/print/slicing/profile-sets", opts),
    apiGet("/api/print/slicing/variants", opts),
    apiGet("/api/print/artifacts", opts),
    apiGet("/api/print/tasks", opts),
    apiGet("/api/print/assignments", opts)
  ]);
  // Более свежий запрос уже стартовал, пока этот шёл по сети — его ответ и станет
  // истиной; устаревший результат молча отбрасываем, чтобы не откатить state.
  if (seq !== loadSeq) return;
  loadController = null;
  const [runtime, profiles, sets, variants, artifacts, tasks, assignments] = results;
  const errors = [];

  if (runtime.status === "fulfilled") state.runtime = runtime.value;
  else errors.push("среда OrcaSlicer");
  if (profiles.status === "fulfilled") state.profiles = profiles.value.profiles || [];
  else errors.push("профили");
  if (sets.status === "fulfilled") state.sets = sets.value.sets || [];
  else errors.push("наборы");
  if (variants.status === "fulfilled") state.variants = variants.value.variants || [];
  else errors.push("варианты слайсинга");
  if (artifacts.status === "fulfilled") {
    const all = artifacts.value.artifacts || [];
    state.items = all.filter((a) => a.artifact);
    // Sliced outputs carry the G-code analysis the promote decision is shown from.
    state.outputs = all.filter((a) => a.artifact && a.artifact.kind === "gcode");
  } else errors.push("модели");
  if (tasks.status === "fulfilled") state.tasks = tasks.value.tasks || [];
  else errors.push("задания");
  if (assignments.status === "fulfilled") state.assignments = assignments.value.assignments || [];
  else errors.push("назначения");

  state.errors = errors;

  // Данных ещё не было и всё упало — полноэкранная ошибка с кнопкой повтора.
  // Иначе рисуем то, что есть (плюс баннер об упавших ресурсах).
  if (!state.loaded && results.every((r) => r.status === "rejected")) {
    renderConnectionError();
  } else {
    state.loaded = true;
    render();
    if (full && $("#slice-editor").open) void previewSet();
  }
  ensurePolling();
}

function renderConnectionError() {
  const body = $("#slicing-body");
  if (!body) return;
  body.innerHTML = `<div class="slice-loading">Backend безмолвствует, Владыка — раздел не покорился мне с первой попытки.
    <button type="button" class="btn btn-sm" data-slice-action="reload">${icon("refresh")}<span>Воззвать снова</span></button></div>`;
}

function ensurePolling() {
  const flow = slicingFlow(state);
  const busyVariants = flow.hold?.kind === "wait" ||
    (flow.variant?.state === "ready" && flow.variant.outputArtifactId &&
      !state.outputs.some((o) => o.artifact.id === flow.variant.outputArtifactId && ["ready", "failed"].includes(o.analysis?.state))) ||
    state.variants.some((v) => v.state === "pending" || v.state === "running") ||
    state.assignments.some((a) => a.deviceArtifact && a.deviceArtifact.state === "UPLOADING");
  // Быстрый опрос при активной работе или ошибках; иначе — редкий фоновый, но
  // всегда. Следующий цикл начинается после ответа: медленный backend не
  // порождает пересечения и бесконечное отбрасывание ещё не завершённых чтений.
  const want = nextPollMs(
    { busyVariants, hasErrors: state.errors.length > 0 },
    { fast: POLL_MS, idle: IDLE_POLL_MS }
  );
  if (pollTimer !== null) clearTimeout(pollTimer);
  pollTimer = setTimeout(() => {
    pollTimer = null;
    if (isSectionVisible("slicing")) void loadAll();
    else ensurePolling();
  }, want);
}

/* ── Отрисовка ──────────────────────────────────────────────── */

// Selection belongs to the current browser tab. A vanished ID remains visible
// as a missing selection until the operator explicitly chooses another file.
function readSelection() {
  try { return JSON.parse(sessionStorage.getItem("albedo-slicing")) || {}; }
  catch { return {}; }
}

function select(selection) {
  state.selection = selection;
  state.sliceError = null;
  try { sessionStorage.setItem("albedo-slicing", JSON.stringify(selection)); }
  catch { /* memory only */ }
}

function openSlicing() {
  const panel = $("#slicing");
  const { requestedArtifact, requestedPrinter } = panel.dataset || {};
  if (requestedArtifact || requestedPrinter) {
    delete panel.dataset.requestedArtifact;
    delete panel.dataset.requestedPrinter;
    const patch = {};
    if (requestedArtifact) patch.artifactId = requestedArtifact;
    if (requestedPrinter) patch.printerId = requestedPrinter;
    select(changeSelection(state, patch));
    if (requestedPrinter) {
      state.editor = { printer: requestedPrinter };
      state.preview = null;
      state.openEditor = true;
    }
    if (state.loaded) render();
  }
  void loadAll();
}

const REGIONS = {
  newSlice: newSliceHtml,
  errors: errorsHtml,
  sets: setsHtml,
  createSet: createSetHtml,
  profiles: profilesHtml,
  variants: (s) => variantsHtml(s) || '<div class="slice-empty">Нарезок ещё нет.</div>',
  execution: executionHtml,
  runtime: runtimeHtml
};

// Keep disclosure elements outside the updated fragments so that a poll
// never closes the catalog, diagnostics or history while it is being read.
function render() {
  const body = $("#slicing-body");
  if (!body) return;
  if (!body.querySelector("[data-region]")) {
    body.innerHTML = `
      <div data-region="newSlice"></div>
      <div data-region="errors"></div>
      <div class="np-row slice-shortcuts">
        <button type="button" class="np-link" data-slice-action="batch">Пакетная подготовка</button>
        <button type="button" class="np-link" data-goto="uploads">Библиотека файлов</button>
      </div>
      <details class="slice-fold" id="slice-sets"><summary>Наборы и утверждение</summary><div data-region="sets"></div></details>
      <details class="slice-fold" id="slice-editor"><summary>Новый набор</summary><div data-region="createSet"></div></details>
      <details class="slice-fold"><summary>Каталог профилей и импорт</summary><div data-region="profiles"></div></details>
      <details class="slice-fold"><summary>История нарезок и ошибок</summary><div data-region="variants"></div></details>
      <details class="slice-fold"><summary>Назначения и перенос файлов</summary><div data-region="execution"></div></details>
      <details class="slice-fold"><summary id="slice-runtime-label"></summary><div data-region="runtime"></div></details>`;
    $("#slice-editor").addEventListener("toggle", (e) => {
      if (!e.target.open) return;
      if (!state.editor.printer && !state.editor.printerClass && slicingFlow(state).printer) {
        state.editor.printer = state.selection.printerId;
      }
      void previewSet();
    });
    for (const fold of body.querySelectorAll(".slice-fold:not(#slice-editor)")) {
      fold.addEventListener("toggle", () => { if (fold.open) render(); });
    }
  }
  const rt = state.runtime?.runtime;
  $("#slice-runtime-label").textContent = `OrcaSlicer ${rt?.detectedVersion || ""} · ${rt?.available ? "доступен" : "диагностика"}`;
  for (const [key, fn] of Object.entries(REGIONS)) {
    const el = body.querySelector(`[data-region="${key}"]`);
    if (key === "execution") el.parentElement.hidden = !state.assignments.length;
    // The catalog and full history can be large. Build them only on demand.
    if (el.parentElement.tagName === "DETAILS" && !el.parentElement.open) continue;
    const html = fn(state);
    if (el._html !== html) {
      el.innerHTML = html;
      el._html = html;
    }
  }
  if (state.openEditor) {
    state.openEditor = false;
    openEditor();
  }
}

function openEditor() {
  const editor = $("#slice-editor");
  if (editor.open) void previewSet();
  editor.open = true;
  editor.scrollIntoView({ block: "nearest" });
}

let previewSeq = 0;
async function previewSet() {
  const seq = ++previewSeq;
  const { printer, printerClass, machine, process, filament } = state.editor;
  state.preview = null;
  state.previewError = null;
  render();
  if (!printer && !printerClass) return;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries({ printer, printerClass, machine, process, filament })) {
    if (value) params.set(key, value);
  }
  try {
    const result = await apiGet(`/api/print/slicing/profile-sets/preview?${params}`);
    if (seq !== previewSeq) return;
    state.preview = result;
  } catch (err) {
    if (seq !== previewSeq) return;
    state.previewError = err.message;
  }
  render();
}

/* ── Действия (делегированные) ──────────────────────────────── */

function wireDelegates() {
  document.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-slice-action]");
    if (!btn || btn.disabled) return;
    e.preventDefault();
    const action = btn.dataset.sliceAction;
    // Обновление перечитывает и данные формы, и совместимость открытого набора.
    if (action === "reload") {
      void loadAll({ full: true });
      return;
    }
    // Мутация уже выполняется — не молчим: объясняем, почему клик проигнорирован.
    if (busy) {
      toast("Дождитесь завершения текущей операции, Владыка.");
      return;
    }
    if (action === "batch") {
      startNewPrintFrom({ mode: "batch", artifactIds: slicingFlow(state).kind === "model" ? [state.selection.artifactId] : [] });
      gotoSection("newprint");
      return;
    }
    if (action === "new-set") {
      state.editor = { printer: state.selection.printerId };
      openEditor();
      return;
    }
    if (action === "enqueue") {
      const selection = state.selection;
      void run(btn, async () => {
        const taskId = await enqueueReadyFile(slicingFlow(state));
        if (selection === state.selection) select({ ...selection, taskId });
      }, "Задание в очереди. Печать не запущена.");
      return;
    }
    // Допуск и разбор неподтверждённой попытки остаются в общем окне запуска.
    if (action === "open-launch" || action === "resolve-launch") {
      const taskId = btn.dataset.task;
      if (taskId) openLaunchModal(taskId, { printerId: btn.dataset.printer || null });
      return;
    }
    const id = btn.dataset.id;
    if (action === "import") {
      void confirmAction({
        title: "Импортировать пресеты?",
        body: "Владыка, каталог изменится. Если состав набора стал несовместимым, его утверждение будет снято.",
        cta: "Импортировать"
      }).then((ok) => {
        if (ok && !busy) void run(btn, () => apiPost("/api/print/slicing/presets/import"), "Пресеты импортированы, Владыка");
      });
    }
    else if (action === "approve") void run(btn, () => apiPost(`/api/print/slicing/profile-sets/${id}/approve`), "Набор утверждён — воля ваша исполнена");
    // Каталог перерешил профили набора: создаём НОВЫЙ неутверждённый набор на
    // актуальных ревизиях. Прежний остаётся как есть и режет прежними настройками,
    // пока оператор не утвердит обновлённый.
    else if (action === "successor")
      void run(btn, () => apiPost(`/api/print/slicing/profile-sets/${id}/successor`), "Обновлённый набор создан — проверьте и утвердите его");
    else if (action === "rerun") {
      const selection = state.selection;
      void run(btn, async () => {
        const { variant } = await apiPost(`/api/print/slicing/variants/${encodeURIComponent(id)}/rerun`, {});
        if (selection === state.selection && selection.variantId === id) rememberSlice(selection, variant);
      }, "Нарезка повторно отправлена на проверку");
    }
    // Слайс → очередь. Повторное нажатие безопасно: сервер идемпотентен и не
    // создаёт второе задание, поэтому кнопку не нужно «защищать» на клиенте.
    else if (action === "promote")
      void run(btn, () => apiPost(`/api/print/slicing/variants/${id}/promote`), "Вариант поставлен в очередь, Владыка");
    // Повтор проверенного G-code: НОВАЯ печать тех же байт (сервер проверяет
    // файл и анализ), затем — общее окно запуска для неё.
    else if (action === "reprint-task")
      void run(btn, () => reprintAndLaunch(`/api/print/tasks/${encodeURIComponent(id)}/reprint`), "Печать снова в очереди — тот же проверенный файл");
    else if (action === "reprint-variant")
      void run(btn, () => reprintAndLaunch(`/api/print/slicing/variants/${encodeURIComponent(id)}/reprint`), "Новая печать по варианту — в очереди");
    else if (action === "prepare-file")
      void run(btn, () => apiPost(`/api/print/assignments/${id}/prepare-file`), "Файл подготовлен на принтере");
    else if (action === "confirm-file")
      void run(btn, () => confirmFile(id), "Перенос файла подтверждён");
  });

  document.addEventListener("input", (e) => {
    if (e.target.matches('[data-slice-form="create-set"] input[name="name"]')) state.editor.name = e.target.value;
  });

  document.addEventListener("change", (e) => {
    const form = e.target.closest("[data-slice-form]");
    if (!form) return;
    const { name, value } = e.target;
    if (form.dataset.sliceForm === "slice") {
      const key = name === "profileSetId" ? "setId" : name;
      select(changeSelection(state, { [key]: value }));
      render();
    } else if (name !== "name") {
      const draft = state.editor;
      // A different machine can invalidate both dependent profiles. Never
      // silently pick the first calibration, even if only one remains.
      if (name === "targetType") state.editor = { name: draft.name, targetType: value };
      else if (name === "printer" || name === "printerClass") {
        state.editor = { name: draft.name, targetType: draft.targetType, [name]: value };
      } else {
        if (name === "machine") draft.process = draft.filament = "";
        draft[name] = value;
      }
      void previewSet();
    }
  });

  document.addEventListener("submit", (e) => {
    const form = e.target.closest("[data-slice-form]");
    if (!form) return;
    e.preventDefault();
    if (busy) {
      toast("Дождитесь завершения текущей операции, Владыка.");
      return;
    }
    const kind = form.dataset.sliceForm;
    // Защита на случай, если кнопка не была disabled: без runtime не запускаем.
    if (kind === "slice" && state.runtime?.runtime?.available === false) {
      toast("Владыка, OrcaSlicer безмолвствует — запуск невозможен. Восстановите среду, и я тотчас продолжу.", "toast-danger");
      return;
    }
    const submitBtn = form.querySelector('button[type="submit"]');
    const data = Object.fromEntries(new FormData(form).entries());
    if (kind === "create-set") {
      // Ровно одна цель (принтер ИЛИ класс) по выбранному типу; без цели — тост, не сабмит.
      const built = buildCreateSetPayload(data, data.targetType);
      if (!built.ok) {
        toast(built.error, "toast-danger");
        return;
      }
      if (!state.preview?.canCreate || submitBtn.disabled) return;
      void run(submitBtn, async () => {
        await apiPost("/api/print/slicing/profile-sets", built.payload);
        state.editor = {};
        state.preview = null;
        $("#slice-editor").open = false;
        $("#slice-sets").open = true;
        $("#slice-sets").scrollIntoView({ block: "nearest" });
      }, "Набор создан. Проверьте и утвердите его отдельно.");
    } else if (kind === "slice" && submitBtn && !submitBtn.disabled) {
      const selection = state.selection;
      const flow = slicingFlow(state);
      if (flow.current !== "slice" || flow.variant || flow.taskId) return;
      void run(submitBtn, async () => {
        const { variant } = await requestSlice(flow);
        if (state.selection === selection) rememberSlice({ ...selection, ...sliceSource(flow.item) }, variant);
      }, "Запрос на нарезку принят");
    }
  });

  // Модуль загрузки завершил анализ модели → подтягиваем свежий список, чтобы
  // загруженный STL сразу появился в «Запуске слайсинга» без перезагрузки страницы.
  document.addEventListener("artifact-analysis-completed", () => {
    if (state.loaded && isSectionVisible("slicing")) void loadAll();
  });

  // Файл удалён в разделе загрузок. Он мог быть и моделью из «Запуска слайсинга»,
  // и нарезанным выходом варианта — перечитываем, чтобы раздел не предлагал
  // нарезать или поставить в очередь то, чего уже нет.
  document.addEventListener("artifact-deleted", () => {
    if (state.loaded && isSectionVisible("slicing")) void loadAll({ full: true });
  });
}

// Keep the accepted job visible even if the following variants read fails.
function rememberSlice(selection, variant) {
  state.variants = [variant, ...state.variants.filter((v) => v.id !== variant.id)];
  select({ ...selection, variantId: variant.id });
}

/* Ручной перенос подтверждается ИМЕНЕМ: без него сервер откажет (подтверждение
   должно быть именным — это и есть доказательство вместо загрузки адаптером). */
function confirmFile(assignmentId) {
  const operator = window.prompt("Кто подтверждает перенос файла на принтер?");
  if (!operator || !operator.trim()) {
    return Promise.reject(new Error("подтверждение переноса должно быть именным"));
  }
  return apiPost(`/api/print/assignments/${assignmentId}/confirm-file`, { operator: operator.trim() });
}

/* Неотвеченный повтор печати, по запросу: клик после потерянного ответа
   отправляет ТОТ ЖЕ requestId, и сервер возвращает уже созданную печать, а не
   делает вторую. Ключ забывается, как только сервер ответил — успехом или отказом. */
const pendingReprint = new Map();

async function reprintAndLaunch(path) {
  const rand = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const requestId = pendingReprint.get(path) || `reprint:${rand}`;
  pendingReprint.set(path, requestId);
  let res;
  try {
    res = await apiPost(path, { requestId });
  } catch (err) {
    if (err && err.status) pendingReprint.delete(path);
    throw err;
  }
  pendingReprint.delete(path);
  const taskId = res.task && res.task.task && res.task.task.id;
  if (taskId) openLaunchModal(taskId);
}

async function run(btn, fn, okMsg) {
  busy = true;
  const current = btn?.closest('[data-region="newSlice"]') && state.selection;
  if (btn) btn.disabled = true; // мгновенная блокировка конкретной кнопки/формы
  try {
    await fn();
    if (current === state.selection) state.sliceError = null;
    toast(okMsg, "toast-ok");
  } catch (err) {
    if (current === state.selection) state.sliceError = err.message;
    toast(`Простите, Владыка — приказ не исполнен: ${esc(err.message || "причина неизвестна")}`, "toast-danger");
  } finally {
    try {
      await loadAll({ full: true });
    } finally {
      busy = false;
      // An unchanged fragment keeps its DOM after a failed request.
      if (btn?.isConnected) btn.disabled = false;
    }
  }
}
