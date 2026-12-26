/* ── Раздел «Планировщик печати»: view ─────────────────────────
   Чистая разметка панелей: (state) → HTML. Состоянием, опросом и мутациями
   владеет controller.js; снапшоты форм — editSnapshot.js. */

import { esc } from "../../util.js";
import { chip, panel } from "../../shared/chips.js";
import { fmtDate, fmtDuration, fmtTime, isoToInput } from "../../shared/format.js";
import { icon } from "../../shared/icons.js";
import { missingFileHtml } from "../../shared/taskFile.js";

const VERDICT = {
  compatible: { label: "совместимо", cls: "ok" },
  review: { label: "проверить", cls: "warn" },
  blocked: { label: "заблокировано", cls: "error" }
};
const DAYNIGHT = { any: "любое", day: "день", night: "ночь" };

/* Ошибка опроса — отдельным баннером НАД данными: последние успешные данные
   остаются на месте, оператор не видит ложного пустого состояния. */
export function errorBanner(state) {
  if (!state.error) return "";
  return `<div class="slice-panel sch-poll-error"><div class="slice-warn">${icon("warn")}Часть данных не обновилась (${esc(state.error)}) — показаны последние полученные; повторю попытку автоматически.</div></div>`;
}

export function queueHtml(state) {
  if (!state.queue.length) {
    return panel("Очередь заданий", `<div class="slice-empty">Очередь пуста, Владыка — Назарик ожидает вашего слова. Соблаговолите добавить задание ниже.</div>`);
  }
  const rows = state.queue.map((row, i) => queueRow(state, row, i)).join("");
  return panel("Очередь заданий", `<ul class="slice-list sch-queue">${rows}</ul>`,
    `<span class="slice-hint">порядок = приоритет планирования</span>`);
}

function queueRow(state, row, index) {
  const t = row.task;
  const entry = row.entry;
  const missing = row.fileInfo?.kind === "missing";
  const tags = [];
  if (t.priority) tags.push(chip(`приоритет ${t.priority}`, "info"));
  if (t.pinnedPrinterId) tags.push(chip(`закреплён: ${esc(t.pinnedPrinterId)}`, "info"));
  if (t.dayNightPreference && t.dayNightPreference !== "any") tags.push(chip(esc(DAYNIGHT[t.dayNightPreference] || t.dayNightPreference), "warn"));
  if (t.unattendedAllowed) tags.push(chip("без присмотра оператора", "warn"));
  if (t.deadline) tags.push(chip(`дедлайн ${fmtDate(t.deadline)}`, "info"));
  if (t.notBefore) tags.push(chip(`не ранее ${fmtDate(t.notBefore)}`, "info"));
  if (!missing && !tags.length) tags.push(`<span class="slice-hint">без ограничений</span>`);

  const targets = state.matrix.printers.filter((p) => p.jobsSupported === true);
  // A removed/monitoring target may still be pinned. A disabled selection is
  // omitted from FormData until the operator explicitly changes or clears it.
  const unavailable = t.pinnedPrinterId && !targets.some((p) => p.id === t.pinnedPrinterId)
    ? `<option selected disabled>${esc(t.pinnedPrinterId)} · недоступен для печати</option>` : "";
  const printerOpts = targets
    .map((p) => `<option value="${esc(p.id)}"${t.pinnedPrinterId === p.id ? " selected" : ""}>${esc(p.name)}</option>`)
    .join("");

  /* Номер — отдельная колонка строки: заголовок, чипы и форма параметров
     выстроены по одной левой границе, а не съезжают под номер. Кнопки строки
     лежат в .row-actions: группой они переезжают на новую строку целиком, а не
     рассыпаются по краям, когда ширины на всё не хватает (узкий экран). */
  return `
    <li class="slice-item sch-row" data-task="${esc(t.id)}" data-version="${entry.version}">
      <span class="sch-ord">${index + 1}</span>
      <div class="sch-row-main">
        <div class="slice-item-head">
          <span class="slice-name">${esc(t.title)}</span>
          ${t.material ? chip(esc(t.material), "mute") : ""}
          <span class="slice-spacer"></span>
          <div class="row-actions">
            <button type="button" class="btn btn-sm btn-icon" data-sch-action="up" title="Поднять в очереди" aria-label="Поднять в очереди">${icon("arrowUp")}</button>
            <button type="button" class="btn btn-sm btn-icon" data-sch-action="down" title="Опустить в очереди" aria-label="Опустить в очереди">${icon("arrowDown")}</button>
            <button type="button" class="btn btn-sm" data-sch-action="toggle-edit">${icon("pencil")}<span>Параметры</span></button>
          </div>
        </div>
        ${missing ? missingFileHtml() : ""}
        ${tags.length ? `<div class="sch-tags">${tags.join("")}</div>` : ""}
        <form class="sch-edit" data-sch-form="params" data-task-version="${t.version}" data-pin="${esc(t.pinnedPrinterId || "")}" hidden>
          <label>Приоритет<input type="number" name="priority" value="${t.priority}" /></label>
          <label>Когда можно печатать<select name="dayNightPreference">
            ${["any", "day", "night"].map((v) => `<option value="${v}"${t.dayNightPreference === v ? " selected" : ""}>${DAYNIGHT[v]}</option>`).join("")}
          </select></label>
          <label>Не ранее<input type="datetime-local" name="notBefore" value="${isoToInput(t.notBefore)}" /></label>
          <label>Дедлайн<input type="datetime-local" name="deadline" value="${isoToInput(t.deadline)}" /></label>
          <label>Закрепить принтер<select name="pin">${unavailable}<option value="">Не закреплять</option>${printerOpts}</select></label>
          <!-- Два РАЗНЫХ вопроса, и подписи обязаны это показывать. «Когда
               можно печатать» — время; «без присмотра» — можно ли выполнять
               печать в отсутствие оператора. Прежняя подпись «без присмотра
               (ночь)» склеивала их в один, и оператор, разрешивший ночь,
               считал, что тем самым разрешил и unattended (или наоборот).
               Флага «ночь» рядом больше нет вовсе: сервер выводит его из
               выбора слева, а не хранит вторым полем для ручной синхронизации. -->
          <label class="sch-check"><input type="checkbox" name="unattended"${t.unattendedAllowed ? " checked" : ""} />
            можно печатать без присутствия оператора
            <span class="slice-hint">(ночной запуск и автоочередь берут только такие задания)</span></label>
          <div class="sch-edit-actions">
            <button type="submit" class="btn btn-primary btn-sm">Сохранить</button>
          </div>
        </form>
      </div>
    </li>`;
}

export function addTaskHtml() {
  return `
    <form class="slice-panel slice-form" data-sch-form="add">
      <div class="slice-panel-head"><b>Добавить задание</b></div>
      <p class="slice-hint">Форма добавит запись без файла. Название не связывает её с загрузками.
        Для печати с файлом откройте <button type="button" class="btn btn-sm" data-goto="newprint">Новую печать</button>.</p>
      <div class="slice-grid">
        <label>Название<input type="text" name="title" required placeholder="Кронштейн v2" /></label>
        <label>Материал<input type="text" name="material" placeholder="PETG" /></label>
        <label>Приоритет<input type="number" name="priority" value="0" /></label>
        <label>Дедлайн<input type="datetime-local" name="deadline" /></label>
      </div>
      <div class="sch-edit-actions">
        <button type="submit" class="btn btn-primary btn-sm">Добавить в очередь</button>
        <span class="slice-hint">Задание встанет в конец очереди — порядок правится стрелками.</span>
      </div>
    </form>`;
}

/* ── Матрица совместимости ─────────────────────────────────────
   Прежде вердикт стоял чипом, а ПРИЧИНА жила только в `title="…"`. На
   телефоне и планшете подсказки по наведению не существует вовсе, то есть
   ответ на единственный важный вопрос — «почему заблокировано?» — был
   физически недоступен на устройстве, с которого чаще всего и смотрят ферму.
   С клавиатуры до него тоже было не добраться.

   Теперь: первая причина видна прямо в ячейке, а вся раскладка (блокеры /
   замечания / предупреждения) раскрывается строкой «задание × принтеры» по
   нажатию. `title` оставлен как дополнительный источник, но больше не
   единственный. */

/** Все причины ячейки, разложенные по важности. */
function cellReasons(res) {
  return {
    blockers: (res.blockers || []).map((x) => x.message),
    reviews: (res.reviews || []).map((x) => x.message),
    warnings: (res.warnings || []).map((x) => x.message)
  };
}

function matrixCell(r, p) {
  const res = r.results.find((x) => x.printerId === p.id);
  if (!res) return `<td class="mx-td"><span class="mx-none">—</span></td>`;
  const v = VERDICT[res.verdict] || { label: res.verdict, cls: "info" };
  const reasons = cellReasons(res);
  const all = [...reasons.blockers, ...reasons.reviews, ...reasons.warnings];
  const eta = res.eta && res.eta.seconds != null ? ` ${fmtDuration(res.eta.seconds)}` : "";
  const verdictChip = chip(esc(v.label) + eta, v.cls);

  if (!all.length) {
    return `<td class="mx-td">${verdictChip}</td>`;
  }

  // Ячейка с причиной — кнопка: до неё доходит Tab, срабатывает Enter/Space,
  // а на тач-устройстве это единственный способ добраться до подробностей.
  const count = all.length > 1 ? `<span class="mx-more">ещё ${all.length - 1}</span>` : "";
  return `
    <td class="mx-td">
      <button type="button" class="mx-cell" data-sch-action="cell" data-task="${esc(r.taskId || r.title)}"
        title="${esc(all.join(" · "))}" aria-expanded="false">
        ${verdictChip}
        <span class="mx-reason">${esc(all[0])}</span>
        ${count}
      </button>
    </td>`;
}

function reasonGroup(label, list, cls) {
  if (!list.length) return "";
  return `
    <div class="mx-group mx-group-${cls}">
      <p class="panel-sub">${esc(label)}</p>
      <ul class="slice-findings">${list.map((m) => `<li class="slice-${cls}">${esc(m)}</li>`).join("")}</ul>
    </div>`;
}

function matrixDetail(r, printers, colspan, expanded) {
  const cards = printers.map((p) => {
    const res = r.results.find((x) => x.printerId === p.id);
    if (!res) return "";
    const v = VERDICT[res.verdict] || { label: res.verdict, cls: "info" };
    const reasons = cellReasons(res);
    const groups = [
      reasonGroup("Блокеры", reasons.blockers, "error"),
      reasonGroup("Замечания", reasons.reviews, "warn"),
      reasonGroup("Предупреждения", reasons.warnings, "hint")
    ].join("");
    return `
      <div class="mx-card mx-card-${esc(v.cls)}">
        <div class="mx-card-head"><b>${esc(p.name)}</b>${chip(esc(v.label), v.cls)}</div>
        ${groups || `<p class="slice-hint">Препятствий нет — можно печатать.</p>`}
      </div>`;
  }).join("");

  return `
    <tr class="mx-detail" data-detail="${esc(r.taskId || r.title)}"${expanded ? "" : " hidden"}>
      <td colspan="${colspan}">
        <div class="mx-detail-head">
          <b>${esc(r.title)}</b>
          <span class="slice-hint">почему на каждом принтере</span>
        </div>
        ${r.results.some((res) => res.blockers?.some((b) => b.code === "no_file")) ? missingFileHtml({ showReason: false }) : ""}
        <div class="mx-cards">${cards}</div>
      </td>
    </tr>`;
}

export function compatibilityHtml(state) {
  const { printers, rows } = state.matrix;
  if (!printers.length) {
    return panel("Матрица совместимости", `<div class="slice-empty">В конфигурации фермы нет ни одного принтера — мне некого выстраивать, Владыка.</div>`);
  }
  if (!rows.length) {
    return panel("Матрица совместимости", `<div class="slice-empty">Нет заданий, которые надлежало бы проверить.</div>`);
  }
  const expanded = state.expandedMatrix instanceof Set ? state.expandedMatrix : new Set();
  const colspan = printers.length + 1;
  const head = `<tr><th scope="col">Задание</th>${printers.map((p) => `<th scope="col">${esc(p.name)}</th>`).join("")}</tr>`;
  const body = rows.map((r) => {
    const key = r.taskId || r.title;
    const cells = printers.map((p) => matrixCell(r, p)).join("");
    return `<tr data-mx-row="${esc(key)}"><th scope="row" class="sch-cell-task">${esc(r.title)}</th>${cells}</tr>
            ${matrixDetail(r, printers, colspan, expanded.has(key))}`;
  }).join("");

  return panel("Матрица совместимости",
    `<div class="sch-matrix-wrap"><table class="sch-matrix"><thead>${head}</thead><tbody>${body}</tbody></table></div>`,
    `<span class="slice-hint">неизвестное критичное значение → «проверить», не «совместимо»</span>`);
}

/* ── План = РЕКОМЕНДАЦИЯ ────────────────────────────────────────
   Раздел честно разделяет пять разных вещей, которые легко спутать:
     1) рекомендация      — что советует планировщик (черновик);
     2) подтверждённый план — что оператор утвердил (ACTIVE);
     3) подготовленный файл — байты доехали до принтера;
     4) DispatchEligibility — разрешение «можно стартовать сейчас»;
     5) фактический запуск  — печать реально идёт.
   Ни одна кнопка здесь не делает 3–5: это только 1 и 2. */

const RELEASE_LABEL = {
  FREE: "свободен",
  PRINTING: "печатает",
  MACHINE_BUSY_UNKNOWN: "занят, остаток времени неизвестен",
  AWAITING_OPERATOR: "ждёт оператора",
  OPERATION_IN_PROGRESS: "идёт ручная операция",
  RELEASE_UNKNOWN_SCHEDULE: "срок неизвестен: нет расписания оператора",
  RELEASE_UNKNOWN_DURATION: "срок неизвестен: нет длительности операции",
  FROZEN_ASSIGNMENT: "занят замороженным назначением",
  AWAITING_PART_REMOVAL: "ждёт снятия детали и подготовки стола"
};

const UNPLACED_LABEL = {
  NO_COMPATIBLE_PRINTER: "нет совместимых принтеров",
  PINNED_PRINTER_UNAVAILABLE: "закреплённый принтер недоступен",
  PRINTER_RELEASE_UNKNOWN: "неизвестно время освобождения принтера",
  ETA_UNKNOWN: "неизвестна длительность печати",
  UNKNOWN: "причина не записана"
};

const SEGMENT = {
  printing: { cls: "print", label: "печать" },
  operator_wait: { cls: "wait", label: "простой в ожидании оператора" },
  operation: { cls: "op", label: "ручная операция" },
  unknown: { cls: "unknown", label: "срок неизвестен" },
  frozen_print: { cls: "frozen", label: "заморожено" },
  planned_print: { cls: "planned", label: "рекомендация" },
  approx_print: { cls: "approx", label: "оценка, не план" }
};

export function planHtml(state) {
  const plan = state.plan;
  const active = state.plans?.find((p) => p.state === "ACTIVE");
  const draft = plan?.plan.state === "DRAFT";
  const canConfirm = draft && plan.canConfirm && plan.staleness?.stale === false && Number.isInteger(plan.plan.version);
  const controls = `
    <button type="button" class="btn btn-primary btn-sm" data-sch-action="recompute-all">${icon("refresh")}<span>Пересчитать рекомендации</span></button>
    ${canConfirm
      ? `<button type="button" class="btn btn-ok btn-sm" data-sch-action="confirm" data-id="${esc(plan.plan.id)}" data-version="${plan.plan.version}">${icon("check")}<span>Подтвердить план вручную</span></button>`
      : ""}`;

  const summary = plan?.plan.state === "ACTIVE" ? "" : panel("Действующий план", active
    ? `<div class="sch-plan-status">${chip(`ревизия ${active.revision}`, "ok")}
        <span>подтверждён ${fmtDate(active.confirmedAt || active.createdAt)}</span>
        ${active.metadata?.staleReason ? `<span class="slice-warn">${esc(active.metadata.staleReason)}</span>` : ""}
      </div>`
    : `<span class="slice-hint">Подтверждённого плана нет. Для ручного запуска он не требуется.</span>`);

  if (!plan) {
    return summary + panel("Рекомендации планировщика",
      `<div class="slice-empty">Рекомендаций ещё нет, Владыка. Повелите пересчитать — и я выстрою их из текущей очереди.</div>`,
      controls);
  }

  const p = plan.plan;
  const stateChip = p.state === "ACTIVE"
    ? chip(`подтверждённый план · ревизия ${p.revision}`, "ok")
    : p.state === "DRAFT"
      ? chip(`рекомендация (не подтверждена) · ревизия ${p.revision}`, "warn")
      : chip(`${esc(p.state)} · ревизия ${p.revision}`, "info");
  const confirmed = p.confirmedAt ? `<span class="slice-hint">подтверждён ${fmtDate(p.confirmedAt)}</span>` : "";
  const stale = plan.staleness && plan.staleness.stale
    ? `<div class="slice-warn sch-stale-plan">${icon("warn")}План устарел. ${esc(plan.staleness.reason || "Исходные данные изменились")}. Пересчитайте рекомендации.</div>`
    : draft && !canConfirm
      ? `<div class="slice-warn sch-stale-plan">Нет назначений и допустимых переносов. Пересчитайте рекомендации.</div>`
      : "";
  const generated = `<span class="slice-hint">рассчитан ${fmtDate(plan.generatedAt || p.createdAt)}</span>`;
  const frozenUntil = plan.frozenUntil
    ? `<span class="slice-hint">заморожено до ${fmtTime(plan.frozenUntil)}</span>`
    : "";

  const explanations = new Map();
  for (const a of [...(plan.assignments || []), ...(plan.frozen || [])]) {
    explanations.set(a.assignment.taskId, a);
  }

  const lanes = (plan.timeline || []).map((lane) => timelineLane(lane, explanations)).join("");
  const cards = (plan.assignments || []).map(assignmentCard).join("");

  return summary + panel(draft ? "Предложение планировщика" : "Действующий план",
    `<div class="sch-plan-status">${stateChip}${confirmed}${generated}${frozenUntil}</div>
     ${draft ? `<p class="slice-hint">Назначений в предложении — ${plan.assignments.length}. Заморожено — ${plan.frozen.length}.
       ${active ? "Подтверждение заменит действующий план. " : ""}Печать не запустится. Для ручного запуска план не требуется.</p>` : ""}
     ${stale}
     ${legendHtml()}
     <div class="sch-lanes">${lanes || `<div class="slice-empty">В конфигурации фермы нет принтеров — линии строить не из чего.</div>`}</div>
     ${cards ? `<div class="sch-cards">${cards}</div>` : ""}
     ${unplacedHtml(plan.unplaced)}`,
    controls);
}

function legendHtml() {
  const items = [
    ["planned", "рекомендация"],
    ["frozen", "подтверждено и заморожено"],
    ["print", "печать идёт"],
    ["wait", "вынужденный простой (сон/отсутствие оператора)"],
    ["op", "ручная операция"],
    ["approx", "оценка, не план"],
    ["unknown", "срок неизвестен"]
  ];
  return `<div class="sch-legend">
    ${items.map(([cls, label]) => `<span class="sch-legend-item"><i class="sch-seg-dot sch-seg-${cls}"></i>${esc(label)}</span>`).join("")}
    <span class="slice-hint">Рекомендация ≠ подтверждённый план ≠ подготовленный файл ≠ разрешение DispatchEligibility ≠ фактический запуск. Здесь только первые два — ни один файл не загружается и ни один принтер не запускается.</span>
  </div>`;
}

function timelineLane(lane, explanations) {
  const release = lane.releaseAtMs != null
    ? chip(`свободен с ${fmtTime(lane.releaseAtMs)}`, lane.waitingForOperator ? "warn" : "ok")
    : chip("время освобождения неизвестно", "error");
  /* Код освобождения — пояснение к чипу времени слева, а не отдельный повод
     для золота: цвет на линии несёт первый чип. */
  const code = chip(esc(RELEASE_LABEL[lane.releaseCode] || lane.releaseCode || "—"), "mute");
  const segments = (lane.segments || []).map((s) => segmentHtml(s, explanations)).join("") ||
    `<span class="slice-empty">ничего не запланировано</span>`;
  return `
    <div class="sch-lane">
      <div class="sch-lane-head">${esc(lane.name || lane.printerId)}</div>
      <div class="sch-lane-meta">${release}${code}</div>
      <div class="sch-lane-reason slice-hint">${esc(lane.releaseReason || "")}</div>
      <div class="sch-lane-body">${segments}</div>
    </div>`;
}

function segmentHtml(seg, explanations) {
  const meta = SEGMENT[seg.kind] || { cls: "unknown", label: seg.kind };
  const window = seg.endMs != null
    ? `${fmtTime(seg.startMs)}–${fmtTime(seg.endMs)}`
    : `${fmtTime(seg.startMs)} — конец неизвестен`;
  const view = seg.taskId ? explanations.get(seg.taskId) : null;
  const ex = view?.explanation || null;
  const flags = [];
  if (ex?.manualStartRequired) flags.push(chip("старт вручную", "warn"));
  if (ex?.requiresUpload) flags.push(chip("файл не подготовлен", "warn"));
  if (seg.approximate) flags.push(chip("оценка", "warn"));
  return `
    <div class="sch-seg sch-seg-${meta.cls}">
      <div class="sch-seg-head"><span class="sch-seg-time">${esc(window)}</span><span class="sch-seg-kind">${esc(meta.label)}</span></div>
      <div class="sch-seg-label">${esc(seg.label || "")}</div>
      ${flags.length ? `<div class="sch-tags">${flags.join("")}</div>` : ""}
    </div>`;
}

function assignmentCard(view) {
  const ex = view.explanation || {};
  const task = view.task || {};
  const binding = view.assignment?.binding || {};
  const eta = ex.etaSeconds != null
    ? `${fmtDuration(ex.etaSeconds)} · ${etaConfidenceLabel(ex.etaConfidence)} · ${etaSourceLabel(ex.etaSource)}`
    : "ETA неизвестна";
  const window = ex.startMs
    ? `${fmtTime(ex.startMs)}${ex.endMs ? "–" + fmtTime(ex.endMs) : ""}`
    : "";
  const bed = ex.bedReleaseMs != null
    ? `стол освободится ≈ ${fmtTime(ex.bedReleaseMs)}${ex.bedReleaseEstimated ? " (оценка)" : ""}`
    : "время освобождения стола неизвестно";
  const revisions = [
    binding.sliceVariantId ? `слайс ${binding.sliceVariantId}` : null,
    binding.machineRevisionId ? `machine ${binding.machineRevisionId}` : null,
    binding.processRevisionId ? `process ${binding.processRevisionId}` : null,
    binding.filamentRevisionId ? `filament ${binding.filamentRevisionId}` : null
  ].filter(Boolean);
  const ops = Array.isArray(ex.manualOperations) && ex.manualOperations.length
    ? `<div class="slice-hint">ручные операции: ${ex.manualOperations
        .map((op) => `${esc(op.label)} (${op.when === "before" ? "до" : "после"}${op.minutes != null ? `, ~${op.minutes} мин` : ""})`)
        .join("; ")}</div>`
    : "";
  const score = Array.isArray(ex.scoreBreakdown) && ex.scoreBreakdown.length
    ? `<details class="slice-details"><summary>почему этот принтер (score ${ex.score ?? 0})</summary>
        <ul class="slice-findings">${ex.scoreBreakdown.map((c) => `<li>${esc(c.label)}: ${c.value > 0 ? "+" : ""}${c.value}</li>`).join("")}</ul>
       </details>`
    : "";
  const alts = Array.isArray(ex.alternatives) && ex.alternatives.length
    ? `<div class="slice-hint">альтернативы: ${ex.alternatives.map((a) => `${esc(a.printerId)} (${a.score})`).join(", ")}</div>`
    : "";
  const blockers = Array.isArray(ex.blockers) && ex.blockers.length
    ? `<ul class="slice-findings">${ex.blockers.map((b) => `<li class="slice-error">${icon("cross")}${esc(b)}</li>`).join("")}</ul>`
    : "";
  const warns = Array.isArray(ex.warnings) && ex.warnings.length
    ? `<ul class="slice-findings">${ex.warnings.map((w) => `<li class="slice-warn">${icon("warn")}${esc(w)}</li>`).join("")}</ul>`
    : "";
  return `
    <div class="sch-assign${ex.frozen ? " sch-assign-frozen" : ""}">
      <div class="sch-assign-head">
        <span class="slice-name">${esc(task.title || view.assignment.taskId)}</span>
        ${chip(esc(ex.printerId || view.assignment.printerId), "mute")}
        ${window ? `<span class="slice-tag">${window}</span>` : ""}
        ${ex.frozen ? chip("заморожено", "info") : chip("рекомендация", "plan")}
      </div>
      <div class="sch-assign-meta">${esc(eta)} · ${esc(bed)}</div>
      <div class="slice-hint">${esc(ex.reason || "")}</div>
      ${revisions.length ? `<div class="slice-hint">ревизии: ${esc(revisions.join(" · "))}</div>` : ""}
      ${ops}${score}${alts}${blockers}${warns}
    </div>`;
}

function unplacedHtml(unplaced) {
  if (!Array.isArray(unplaced) || !unplaced.length) return "";
  return `<div class="sch-unplaced"><p class="panel-sub">Не поставлены в план</p><ul class="slice-findings">
      ${unplaced.map((u) => `<li class="slice-warn">${icon("warn")}${esc(u.title)} — <code>${esc(u.code || "UNKNOWN")}</code> ${esc(UNPLACED_LABEL[u.code] || "")}: ${esc(u.reason)}${
        u.hint ? ` <span class="slice-hint">(${esc(u.hint.note)}: ${esc(u.hint.printerId)} ${fmtTime(u.hint.startMs)}–${fmtTime(u.hint.endMs)})</span>` : ""
      }</li>`).join("")}
     </ul></div>`;
}

function etaConfidenceLabel(confidence) {
  return confidence === "exact" ? "точная ETA"
    : confidence === "preliminary" ? "предварительная ETA"
    : "достоверность ETA неизвестна";
}

export function nightHtml(state) {
  const n = state.night;
  if (!n) return "";
  const buffer = `<span class="slice-hint">окно ${esc(n.window)} · буфер +${Math.round((n.safetyBufferRatio || 0) * 100)}% (предварительно, без исторического P90)</span>`;
  const candidates = (n.candidates || []).length
    ? `<ul class="slice-list">${n.candidates.map((c) => `
        <li class="slice-item">
          <div class="slice-item-head">
            <span class="slice-name">${esc(c.title)}</span>
            ${chip(`принтер ${esc(c.printerId)}`, "ok")}
            ${c.bufferedEtaSeconds != null ? chip(`≈ ${fmtDuration(c.bufferedEtaSeconds)}${c.preliminary ? " предв." : ""}`, "info") : ""}
          </div>
        </li>`).join("")}</ul>`
    : `<div class="slice-empty">Достойных ночи кандидатов нет, Владыка. Я требую от них: готовый слайс, утверждённый набор, известную ETA, достаток материала, свежую телеметрию, чистый стол и дозволение печатать без присмотра.</div>`;
  const rejected = (n.rejected || []).length
    ? `<details class="slice-details"><summary>Отклонённые кандидаты (${n.rejected.length})</summary>
        <ul class="slice-findings">${n.rejected.map((r) => `<li class="slice-warn">${icon("warn")}${esc(r.title)} → ${esc(r.printerId)}: ${esc((r.reasons || []).join("; "))}</li>`).join("")}</ul>
       </details>`
    : "";
  return panel("Ночные кандидаты", `${candidates}${rejected}`, buffer);
}

/* ── Мелочи ─────────────────────────────────────────────────── */

function etaSourceLabel(source) {
  return source === "slice_variant" ? "слайс"
    : source === "gcode_analysis" ? "G-code"
    : "нет данных";
}
