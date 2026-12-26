/* ── Раздел «Планировщик печати»: view ─────────────────────────
   Чистая разметка панелей: (state) → HTML. Состоянием, опросом и мутациями
   владеет controller.js; снапшоты форм — editSnapshot.js. */

import { esc } from "../../util.js";
import { chip, panel } from "../../shared/chips.js";
import { fmtDate, fmtDuration, fmtTime, isoToInput } from "../../shared/format.js";
import { icon } from "../../shared/icons.js";
import { missingFileHtml, TASK_STATE } from "../../shared/taskFile.js";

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
  const rows = state.queue.map((row, i) => queueRow(state, row, i)).join("");
  return panel(`Очередь заданий · ${state.queue.length}`,
    `<p class="slice-hint">Для ручного запуска план не нужен. Порядок влияет на следующий расчёт.</p>
     ${rows ? `<ol class="slice-list sch-queue">${rows}</ol>` : '<div class="slice-empty">Очередь пуста. Выберите файл в «Новой печати».</div>'}`,
    `<button type="button" class="btn btn-sm btn-primary" data-goto="newprint">Новая печать</button>`);
}

function printerName(state, id) {
  return state.matrix?.printers.find((p) => p.id === id)?.name || id || "—";
}

// The hall already polls launch readiness. Reuse its primary problem for the
// same printer. Compatibility alone never promises a start.
function queueStatus(state, row, matrixRow) {
  const { task } = row;
  const readiness = state.readiness?.find((r) => r.taskId === task.id);
  const pin = task.pinnedPrinterId;
  const assigned = row.assignment && !row.assignment.invalidatedAt &&
    !["CANCELLED", "RELEASED", "PROPOSED"].includes(row.assignment.state) ? row.assignment.printerId : null;
  const id = pin || assigned || readiness?.printerId || task.targetPrinter;
  const printer = state.matrix.printers.find((p) => p.id === id || p.name === id);
  const target = printer?.id || id;
  const result = matrixRow?.results.find((r) => r.printerId === target) ||
    (!id && matrixRow?.results.length === 1 ? matrixRow.results[0] : null);
  const ready = !id || !readiness?.printerId || readiness.printerId === target ? readiness : null;
  const problem = ready?.primaryProblem;
  const operations = state.matrix.operations?.filter((op) => op.printerId === target && op.blocking) || [];
  const label = pin ? `Закреплён · ${printerName(state, pin)}`
    : `Без закрепления${id ? ` · ${printerName(state, target)}` : ""}`;
  let issue = result?.blockers?.[0];
  let severity = "error";
  // While a start is unresolved the operator must check that attempt first,
  // even if the printer has also stopped answering.
  if (row.run ? row.run.startedAt === null && row.run.state !== "RUNNING" : ready?.state === "unconfirmed") {
    return { label, html: `<div class="sch-next">${chip("Запуск не подтверждён", "warn")}
      <button type="button" class="btn btn-sm" data-act="launch" data-task="${esc(task.id)}">Разобраться с запуском</button></div>` };
  }
  if (row.run || ready?.state === "running") {
    return { label, html: `<div class="sch-next"><span class="slice-hint">${esc(ready?.summary || "Запуск уже выполняется")}</span>
      <button type="button" class="btn btn-sm" data-act="task" data-task="${esc(task.id)}">Ход печати</button></div>` };
  }
  if (row.fileInfo?.kind === "missing" || problem?.code === "NO_FILE" || issue?.code === "no_file") {
    return { label, html: `<div class="mx-reason">${missingFileHtml()}</div>` };
  }
  if (!state.matrix.printers.length && !pin) {
    issue = { code: "printer_offline", message: "Нет доступных принтеров" };
  } else if (pin && (!printer || printer.jobsSupported === false)) {
    issue = { code: "monitoring_only", message: printer ? "Принтер только для наблюдения" : "Закреплённый принтер недоступен" };
  } else if (printer?.online === false) {
    issue = { code: "printer_offline", message: "Нет связи с принтером. Проверьте питание и подключение." };
  } else if (operations.length) {
    const op = operations.find((o) => o.cycle === "current") || operations[0];
    issue = { code: "manual_operation_required", message: `${op.label} · блокируют запуск ${operations.length}` };
  } else if (!id && !result && !problem && matrixRow?.results.length &&
    matrixRow.results.every((res) => res.verdict === "blocked")) {
    issue = { message: "Нет совместимого принтера. Раскройте сравнение для проверки причин." };
  } else if (problem && !issue) {
    issue = { code: problem.code.toLowerCase(), message: problem.title };
    if (problem.kind === "confirmable") severity = "warn";
  } else if (!issue) {
    severity = "warn";
    if (task.reason) issue = { message: task.reason };
    else if (ready?.needsConfirmation) issue = { message: ready.summary };
    else if (result?.reviews?.length) issue = result.reviews[0];
    else if (result?.warnings?.length) {
      severity = "info";
      issue = result.warnings[0];
    }
  }
  const code = issue?.code || "";
  const title = severity === "error" ? "Запрет" : severity === "warn" ? "Проверить" : "Предупреждение";
  const text = issue ? chip(title, severity) + `<span class="mx-reason">${esc(issue.message)}</span>`
    : `<span class="slice-hint">${esc(ready?.summary || "Готовность проверяется перед запуском")}</span>`;
  let action = `data-act="launch" data-task="${esc(task.id)}"`;
  let name = "Проверить запуск";
  if (code === "monitoring_only" && pin) {
    return { label, html: `<div class="sch-next">${text}</div>`, changePin: true };
  } else if (["manual_operation_required", "bed_awaiting_clearance", "bed_not_clear", "maintenance", "operator_intervention_required"].includes(code)) {
    action = 'data-goto="operations"';
    name = "Оператор";
  } else if (["printer_offline", "telemetry_missing", "telemetry_stale", "printer_error", "printer_fault"].includes(code)) {
    action = 'data-goto="hardware"';
    name = "Оборудование";
  } else if (row.fileInfo?.kind === "model" && task.artifactId) {
    action = `data-goto="slicing" data-artifact-id="${esc(task.artifactId)}" data-printer-id="${esc(target || "")}"`;
    name = "К слайсингу";
  }
  return { label, html: `<div class="sch-next">${text}<button type="button" class="btn btn-sm" ${action}>${name}</button></div>` };
}

function queueRow(state, row, index) {
  const { task: t, entry } = row;
  const matrixRow = state.matrix.rows?.find((r) => r.taskId === t.id);
  const { label, html, changePin } = queueStatus(state, row, matrixRow);
  const expanded = state.comparisons?.has(t.id);
  const targets = state.matrix.printers.filter((p) => p.jobsSupported === true);
  // A removed/monitoring target may still be pinned. A disabled selection is
  // omitted from FormData until the operator explicitly changes or clears it.
  const unavailable = t.pinnedPrinterId && !targets.some((p) => p.id === t.pinnedPrinterId)
    ? `<option selected disabled>${esc(t.pinnedPrinterId)} · недоступен для печати</option>` : "";
  const printerOpts = targets
    .map((p) => `<option value="${esc(p.id)}"${t.pinnedPrinterId === p.id ? " selected" : ""}>${esc(p.name)}</option>`)
    .join("");

  return `
    <li class="slice-item sch-row" data-task="${esc(t.id)}" data-version="${entry.version}">
      <span class="sch-ord">${index + 1}</span>
      <div class="sch-row-main">
        <div class="slice-item-head">
          <button type="button" class="np-link slice-name" data-act="task" data-task="${esc(t.id)}">${esc(t.title)}</button>
          ${chip(esc(TASK_STATE[t.state] || t.state), "mute")}
          ${t.material ? chip(esc(t.material), "mute") : ""}
          <span class="sch-pin">${esc(label)}</span>
          ${t.unattendedAllowed ? chip("Разрешено без присмотра", "warn") : '<span class="slice-hint">Только с оператором</span>'}
        </div>
        ${html}
        <div class="sch-tools">
          ${matrixRow && state.matrix.printers.length ? `<button type="button" class="btn btn-sm" data-sch-action="compare" aria-expanded="${!!expanded}">Сравнить принтеры</button>` : ""}
          <button type="button" class="btn btn-sm" data-sch-action="toggle-edit" aria-expanded="false">${icon("pencil")}<span>${changePin ? "Сменить принтер" : "Параметры"}</span></button>
          <span class="row-actions">
            <button type="button" class="btn btn-sm btn-icon" data-sch-action="up" title="Поднять в очереди" aria-label="Поднять в очереди"${index === 0 ? " disabled" : ""}>${icon("arrowUp")}</button>
            <button type="button" class="btn btn-sm btn-icon" data-sch-action="down" title="Опустить в очереди" aria-label="Опустить в очереди"${index === state.queue.length - 1 ? " disabled" : ""}>${icon("arrowDown")}</button>
          </span>
        </div>
        ${matrixRow ? `<div class="sch-comparison"${expanded ? "" : " hidden"}>${printerCards(matrixRow, state.matrix.printers, state.matrix.operations)}</div>` : ""}
        <form class="sch-edit" data-sch-form="params" data-task-version="${t.version}" data-pin="${esc(t.pinnedPrinterId || "")}" hidden>
          <label>Приоритет<input type="number" name="priority" value="${t.priority}" /></label>
          <label>Время для ночного подбора и автоочереди<select name="dayNightPreference">
            ${["any", "day", "night"].map((v) => `<option value="${v}"${t.dayNightPreference === v ? " selected" : ""}>${DAYNIGHT[v]}</option>`).join("")}
          </select></label>
          <label>Не ранее<input type="datetime-local" name="notBefore" value="${isoToInput(t.notBefore)}" /></label>
          <label>Срок<input type="datetime-local" name="deadline" value="${isoToInput(t.deadline)}" /></label>
          <label>Закрепить принтер<select name="pin">${unavailable}<option value="">Не закреплять</option>${printerOpts}</select></label>
          <span class="slice-hint">«Не ранее» задаёт начало при расчёте плана. На ручной запуск это поле не влияет.</span>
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
    <details class="slice-fold" data-fold="add"><summary>Добавить запись без файла</summary>
    <form class="slice-form" data-sch-form="add">
      <p class="slice-hint">Запись без файла нельзя напечатать. Название не связывает её с загрузками. Печать с файлом создаст отдельное задание.
        Для печати с файлом откройте <button type="button" class="btn btn-sm" data-goto="newprint">Новую печать</button>.</p>
      <div class="slice-grid">
        <label>Название<input type="text" name="title" required placeholder="Кронштейн v2" /></label>
        <label>Материал<input type="text" name="material" placeholder="PETG" /></label>
        <label>Приоритет<input type="number" name="priority" value="0" /></label>
        <label>Срок<input type="datetime-local" name="deadline" /></label>
      </div>
      <div class="sch-edit-actions">
        <button type="submit" class="btn btn-primary btn-sm">Добавить в очередь</button>
        <span class="slice-hint">Задание встанет в конец очереди — порядок правится стрелками.</span>
      </div>
    </form></details>`;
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

function matrixCell(r, p, expanded) {
  const res = r.results.find((x) => x.printerId === p.id);
  if (!res) return `<td class="mx-td" data-printer="${esc(p.name)}"><span class="mx-none">—</span></td>`;
  const v = VERDICT[res.verdict] || { label: res.verdict, cls: "info" };
  const reasons = cellReasons(res);
  const all = [...reasons.blockers, ...reasons.reviews, ...reasons.warnings];
  const eta = res.eta && res.eta.seconds != null ? ` ${fmtDuration(res.eta.seconds)}` : "";
  const verdictChip = chip(esc(v.label) + eta, v.cls);

  if (!all.length) {
    return `<td class="mx-td" data-printer="${esc(p.name)}">${verdictChip}</td>`;
  }

  // Ячейка с причиной — кнопка: до неё доходит Tab, срабатывает Enter/Space,
  // а на тач-устройстве это единственный способ добраться до подробностей.
  const count = all.length > 1 ? `<span class="mx-more">ещё ${all.length - 1}</span>` : "";
  return `
    <td class="mx-td" data-printer="${esc(p.name)}">
      <button type="button" class="mx-cell" data-sch-action="cell" data-task="${esc(r.taskId || r.title)}"
        title="${esc(all.join(" · "))}" aria-expanded="${expanded}">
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

const BED_STATE = {
  CLEAR: "свободен", AWAITING_CLEARANCE: "ждал снятия детали", RUNNING: "шёл цикл печати",
  RESERVED: "зарезервирован", UNKNOWN: "неизвестно"
};

export function lastBedAge(p) {
  if (p.online !== false || !p.lastCycle) return "";
  const age = Math.floor((Date.now() - Date.parse(p.lastCycle.updatedAt)) / 60000);
  return !Number.isFinite(age) || age < 0 ? "давность неизвестна" :
    age < 1 ? "менее минуты назад" : age < 60 ? `${age} мин назад` :
    age < 1440 ? `${Math.floor(age / 60)} ч назад` : `${Math.floor(age / 1440)} дн. назад`;
}

function lastBed(p) {
  if (p.online !== false) return "";
  const bed = p.lastCycle;
  return `<div class="slice-warn">Нет связи</div><div class="slice-hint">${bed
    ? `Последняя запись о столе · ${esc(BED_STATE[bed.state] || bed.state)} · ${fmtDate(bed.updatedAt)} (${lastBedAge(p)})`
    : "Нет записи о состоянии стола"}</div>`;
}

function volumeHtml(p, res) {
  const size = (v) => [v.x, v.y, v.z].map((n) => Number(n).toLocaleString("ru-RU")).join(" × ") + " мм";
  const source = { manual: "Введено вручную", catalog: "Каталог",
    printer: p.protocol === "moonraker" ? "Пределы осей · Moonraker position_max" : "Данные принтера" };
  const values = [
    p.buildVolume && `${source[p.buildVolumeSource] || "Область принтера"} · ${size(p.buildVolume)}`,
    res.profileVolume && `${res.volumeFromSlice ? "Профиль слайса" : "Утверждённый профиль"} · ${size(res.profileVolume)}`
  ].filter(Boolean);
  return values.length ? `<p class="slice-hint">${values.join("<br>")}</p>` : "";
}

function printerCards(r, printers, operations = []) {
  const cards = printers.map((p) => {
    const res = r.results.find((x) => x.printerId === p.id);
    if (!res) return "";
    const v = VERDICT[res.verdict] || { label: res.verdict, cls: "info" };
    // The missing-file notice is shared by the whole job.
    const reasons = cellReasons({ ...res, blockers: res.blockers?.filter((b) => b.code !== "no_file") });
    const holds = operations.filter((op) => op.blocking && op.printerId === p.id);
    const groups = [
      reasonGroup("Блокеры", reasons.blockers, "error"),
      reasonGroup("Замечания · проверить", reasons.reviews, "warn"),
      reasonGroup("Предупреждения", reasons.warnings, "hint")
    ].join("");
    return `
      <div class="mx-card mx-card-${esc(v.cls)}">
        <div class="mx-card-head"><b>${esc(p.name)}</b>${chip(esc(v.label), v.cls)}
          ${res.eta?.seconds != null ? fmtDuration(res.eta.seconds) : ""}</div>
        ${p.jobsSupported === false ? chip("Только наблюдение", "mute") : ""}
        ${lastBed(p)}
        ${holds.length ? `<button class="np-link" data-goto="operations">Оператор · блокируют запуск ${holds.length}</button>` : ""}
        ${groups}
        ${volumeHtml(p, res)}
      </div>`;
  }).join("");
  return `<div class="mx-cards">${cards}</div>`;
}

function matrixDetail(r, printers, colspan, expanded, operations) {
  return `
    <tr class="mx-detail" data-detail="${esc(r.taskId || r.title)}"${expanded ? "" : " hidden"}>
      <td colspan="${colspan}">
        <div class="mx-detail-head">
          <b>${esc(r.title)}</b>
          <span class="slice-hint">почему на каждом принтере</span>
        </div>
        ${r.results.some((res) => res.blockers?.some((b) => b.code === "no_file")) ? missingFileHtml({ showReason: false }) : ""}
        ${printerCards(r, printers, operations)}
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
    const cells = printers.map((p) => matrixCell(r, p, expanded.has(key))).join("");
    return `<tr data-mx-row="${esc(key)}"><th scope="row" class="sch-cell-task">${esc(r.title)}</th>${cells}</tr>
            ${matrixDetail(r, printers, colspan, expanded.has(key), state.matrix.operations)}`;
  }).join("");

  return panel("Матрица совместимости",
    `<div class="sch-matrix-wrap"><table class="sch-matrix"><thead>${head}</thead><tbody>${body}</tbody></table></div>`,
    `<span class="slice-hint">неизвестное критичное значение → «проверить», не «совместимо»</span>`);
}

const CYCLES = {
  current: "Текущий цикл", previous: "Прошлые циклы", none: "Без привязки к циклу", unknown: "Цикл не установлен"
};

function groupBy(rows, key) {
  const groups = new Map();
  for (const row of rows) {
    const id = key(row);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }
  return groups;
}

export function operationsHtml(state) {
  const ops = state.matrix.operations || [];
  if (!ops.length) return "";
  const blocking = (rows) => rows.filter((op) => op.blocking).length;
  const groups = groupBy(ops, (op) => JSON.stringify([op.printerId, op.type]));
  const rows = Array.from(groups, ([key, group]) => {
    const first = group[0];
    const cycles = Object.entries(CYCLES).map(([cycle, label]) => {
      const items = group.filter((op) => op.cycle === cycle);
      if (!items.length) return "";
      const details = items.map((op) => `<li>${fmtDate(op.createdAt)} · ${esc(op.id)} · ${esc(op.bedCycleId || "—")}
        · ${esc(op.state)} · ${op.blocking ? "блокирует" : "не блокирует"} · ${esc(op.reason || "причина не записана")}</li>`).join("");
      return `<details class="slice-details" data-fold="ops-${esc(key)}-${cycle}">
        <summary>${label} · ${items.length} · блокируют ${blocking(items)}</summary>
        <ul class="sch-history">${details}</ul></details>`;
    }).join("");
    return `<div class="slice-item"><b>${esc(printerName(state, first.printerId))} · ${esc(first.label)}</b>${cycles}</div>`;
  }).join("");
  return panel(`Открытые операции · ${ops.length} · блокируют ${blocking(ops)}`,
    `<div class="mx-cards">${rows}</div>`, '<button class="btn btn-sm" data-goto="operations">Оператор</button>');
}

const RELEASE_LABEL = {
  FREE: "свободен",
  PRINTING: "печатает",
  MACHINE_BUSY_UNKNOWN: "занят, остаток времени неизвестен",
  AWAITING_OPERATOR: "ждёт оператора",
  OPERATION_IN_PROGRESS: "идёт ручная операция",
  RELEASE_UNKNOWN_SCHEDULE: "срок ручных операций неизвестен",
  RELEASE_BLOCKED_FAILED_OPERATION: "операция не выполнена",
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
  const canConfirm = draft && !state.error && plan.canConfirm && plan.staleness?.stale === false && Number.isInteger(plan.plan.version);
  const controls = state.activeOnly ? "" : `
    <button type="button" class="btn btn-primary btn-sm" data-sch-action="recompute-all">${icon("refresh")}<span>Пересчитать рекомендации</span></button>
    ${canConfirm
      ? `<button type="button" class="btn btn-ok btn-sm" data-sch-action="confirm" data-id="${esc(plan.plan.id)}" data-version="${plan.plan.version}">${icon("check")}<span>Подтвердить план вручную</span></button>`
      : ""}`;

  const summary = plan?.plan.state === "ACTIVE" ? "" : state.activePlan?.plan?.state === "ACTIVE"
    ? planHtml({ ...state, plan: state.activePlan, activeOnly: true })
    : panel("Действующий план", active
    ? `<div class="sch-plan-status">${chip(`ревизия ${active.revision}`, "ok")}
        <span>подтверждён ${fmtDate(active.confirmedAt || active.createdAt)}</span>
        ${active.metadata?.staleReason ? `<span class="slice-warn">${esc(active.metadata.staleReason)}</span>` : ""}
      </div>`
    : `<span class="slice-hint">Подтверждённого плана нет. Для ручного запуска он не требуется.</span>`);

  if (!plan) {
    return summary + panel("Рекомендации планировщика",
      `<div class="slice-empty">Рекомендаций пока нет. Рассчитайте план, если хотите распределить очередь по принтерам.</div>`,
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
    : draft && (state.error || !plan.staleness || !Number.isInteger(plan.plan.version))
      ? '<div class="slice-warn sch-stale-plan">Актуальность предложения не подтверждена. Дождитесь обновления.</div>'
    : draft && !canConfirm
      ? `<div class="slice-warn sch-stale-plan">Нет назначений и допустимых переносов. Пересчитайте рекомендации.</div>`
      : "";
  const generated = `<span class="slice-hint">рассчитан ${fmtDate(plan.generatedAt || p.createdAt)}</span>`;
  const frozenUntil = plan.frozenUntil
    ? `<span class="slice-hint">заморожено до ${fmtDate(plan.frozenUntil)}</span>`
    : "";

  const explanations = new Map();
  for (const a of [...(plan.assignments || []), ...(plan.frozen || [])]) {
    explanations.set(a.assignment.taskId, a);
  }

  const lanes = (plan.timeline || []).map((lane) => timelineLane(lane, explanations, p.id)).join("");
  const frozen = new Set((plan.frozen || []).map((a) => a.assignment.taskId));
  const assignments = Array.from(explanations.values(), (a) => {
    const locked = frozen.has(a.assignment.taskId) || a.explanation?.frozen;
    return `<li>${esc(a.task?.title || a.assignment.taskId)} → ${esc(printerName(state, a.assignment.printerId))}
      ${locked ? chip("заморожено", "info") : ""}</li>`;
  }).join("");
  const cards = Array.from(explanations.values(), (a) => assignmentCard(a, p)).join("");
  const codes = (plan.unplaced || []).map((u) => `<li>${esc(u.title)} · <code>${esc(u.code || "UNKNOWN")}</code></li>`).join("");
  return summary + panel(draft ? "Предложение планировщика" : "Действующий план",
    `<div class="sch-plan-status">${stateChip}${confirmed}${generated}${frozenUntil}</div>
     ${stale}
     ${unplacedHtml(plan.unplaced)}
     <div class="sch-plan-status slice-hint">Назначений · ${explanations.size} · Заморожено · ${frozen.size}</div>
     ${assignments ? `<ul class="sch-placements">${assignments}</ul>` : ""}
     ${draft ? `<p class="slice-hint">${active ? "Подтверждение заменит действующий план. " : ""}Подтверждение плана не запускает печать.</p>` : ""}
     <details class="slice-fold" data-fold="timeline-${esc(p.id)}">
       <summary>Шкала времени, оценки и детали расчёта</summary>
       ${legendHtml()}
       <div class="sch-lanes">${lanes || '<div class="slice-empty">Нет данных о принтерах в расчёте.</div>'}</div>
       ${cards ? `<div class="sch-cards">${cards}</div>` : ""}
       ${codes ? `<ul>${codes}</ul>` : ""}
     </details>`,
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

function timelineLane(lane, explanations, planId) {
  const release = lane.releaseAtMs != null
    ? chip(`свободен с ${fmtTime(lane.releaseAtMs)}`, lane.waitingForOperator ? "warn" : "ok")
    : chip("время освобождения неизвестно", "error");
  /* Код освобождения — пояснение к чипу времени слева, а не отдельный повод
     для золота: цвет на линии несёт первый чип. */
  const code = chip(esc(RELEASE_LABEL[lane.releaseCode] || lane.releaseCode || "—"), "mute");
  const all = lane.segments || [];
  const unknown = all.filter((s) => s.kind === "unknown" && s.operationId);
  const groups = groupBy(unknown, (s) => s.operationType || "unknown");
  const segments = all.map((s) => {
    const group = s.kind === "unknown" && s.operationId && groups.get(s.operationType || "unknown");
    if (!group) return segmentHtml(s, explanations);
    if (s !== group[0]) return "";
    const records = group.map((op) => `<li>${esc(op.operationId)} · ${op.operationCreatedAtMs != null
      ? fmtDate(op.operationCreatedAtMs) : "дата операции неизвестна"}</li>`).join("");
    return `<details class="sch-seg sch-seg-unknown" data-fold="history-${esc(planId)}-${esc(lane.printerId)}-${esc(s.operationType)}">
      <summary>${esc(s.label)} · ${group.length} в расчёте · конец неизвестен</summary>
      <ul class="sch-history">${records}</ul></details>`;
  }).join("") || '<span class="slice-empty">ничего не запланировано</span>';
  const legacy = unknown.length > 0 && !unknown.some((s) => s.unknownCause);
  const cause = legacy && lane.releaseCode === "RELEASE_UNKNOWN_SCHEDULE"
    ? "Первичная причина неизвестна. В снимке плана не указано, какая операция задержала остальные."
    : lane.releaseReason;
  return `
    <div class="sch-lane">
      <div class="sch-lane-head">${esc(lane.name || lane.printerId)}</div>
      <div class="sch-lane-meta">${release}${code}</div>
      <div class="sch-lane-reason slice-hint">${esc(cause || "")}</div>
      ${unknown.length ? '<button type="button" class="btn btn-sm" data-goto="operations">Оператор</button>' : ""}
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

function assignmentCard(view, plan) {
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
    ? `<details class="slice-details" data-fold="score-${esc(plan.id)}-${esc(view.assignment.taskId)}"><summary>почему этот принтер (баллы ${ex.score ?? 0})</summary>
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
        ${ex.frozen ? chip("заморожено", "info") : plan.state === "ACTIVE" ? chip("подтверждено", "ok") : chip("рекомендация", "plan")}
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
      ${unplaced.map((u) => `<li class="slice-warn">${icon("warn")}<span>${esc(u.title)} — ${esc(UNPLACED_LABEL[u.code] || "")}. ${esc(u.reason)}${
        u.hint ? ` <span class="slice-hint">(${esc(u.hint.note)}: ${esc(u.hint.printerId)} ${fmtTime(u.hint.startMs)}–${fmtTime(u.hint.endMs)})</span>` : ""
      }</span></li>`).join("")}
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
  const chosen = new Map((n.candidates || []).map((c) => [c.taskId, c]));
  const others = groupBy(n.rejected || [], (r) => r.taskId);
  const ids = new Set([...chosen.keys(), ...others.keys()]);
  const rows = Array.from(ids, (id) => {
    const pick = chosen.get(id);
    const alternatives = others.get(id) || [];
    const title = pick?.title || alternatives[0]?.title || id;
    const reasons = alternatives.map((alt) => `<li><b>${esc(printerName(state, alt.printerId))}</b> · ${esc(alt.reasons.join(" · "))}</li>`).join("");
    const status = pick
      ? `${esc(printerName(state, pick.printerId))} · ≈ ${fmtDuration(pick.bufferedEtaSeconds)} с запасом · ${pick.canStartNow ? "можно запустить сейчас" : "сейчас запуск не подтверждён"}`
      : "не подобран принтер";
    return `<details class="slice-details" data-fold="night-${esc(id)}">
      <summary><b>${esc(title)}</b> · ${status}</summary>
      ${pick?.startBlockers?.length ? reasonGroup("Мешает запуску сейчас", pick.startBlockers, "error") : ""}
      ${reasons ? `<div class="slice-hint">Другие варианты и причины отказа</div><ul class="sch-placements">${reasons}</ul>` : ""}
    </details>`;
  }).join("");
  return `<details class="slice-fold" data-fold="night">
    <summary>Ночной подбор · кандидатов ${chosen.size} из ${ids.size}</summary>
    <p class="slice-hint">Предварительный прогноз · окно ${esc(n.window)} · запас ${Math.round((n.safetyBufferRatio || 0) * 100)}%.
      Внутри окна учитывается оставшееся время, вне окна — полное следующее окно.
      Для подбора дополнительно нужен подтверждённый остаток материала на всё время с запасом.
      Просмотр ничего не резервирует и не запускает.</p>
    ${rows}
  </details>`;
}

/* ── Мелочи ─────────────────────────────────────────────────── */

function etaSourceLabel(source) {
  return source === "slice_variant" ? "слайс"
    : source === "gcode_analysis" ? "G-code"
    : "нет данных";
}
