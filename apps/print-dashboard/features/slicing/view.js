/* ── Раздел «Слайсинг и профили»: view ─────────────────────────
   Чистая разметка панелей раздела: (state) → HTML. Состоянием и сетью
   владеет controller.js; каждая функция получает state параметром и ничего
   не мутирует. */

import { esc } from "../../util.js";
import { chip } from "../../shared/chips.js";
import { artifactNames, fmtBytes, fmtDuration, fmtWhen } from "../../shared/format.js";
import { projectSettingsNote } from "../newprint/view.js";
import { printerChoices, variantPromotable } from "../newprint/model.js";
import { createSetBlockReason, slicingFlow, targetOptions } from "./formModel.js";
import { icon } from "../../shared/icons.js";

const TYPE_LABEL = { machine: "Принтер", process: "Печать", filament: "Филамент" };
const STATUS = {
  active: { label: "активен", cls: "ok" },
  quarantined: { label: "карантин", cls: "warn" },
  invalid: { label: "невалиден", cls: "error" }
};
const VALIDATION = {
  valid: { label: "совместим", cls: "ok" },
  warnings: { label: "с предупреждениями", cls: "warn" },
  blocked: { label: "есть блокеры", cls: "error" }
};
const VARIANT_STATE = {
  pending: { label: "в очереди", cls: "info", pulse: true },
  running: { label: "слайсинг…", cls: "info", pulse: true },
  ready: { label: "готово", cls: "ok" },
  failed: { label: "ошибка", cls: "error" },
  blocked: { label: "заблокировано", cls: "error" }
};

export function statusLabel(status) {
  return (STATUS[status] || { label: status }).label;
}

export function errorsHtml(state) {
  if (!state.errors.length) return "";
  return `
    <div class="slice-panel slice-errbox">
      <div class="slice-block">${icon("blocked")}Мне не покорились: ${state.errors.map((e) => esc(e)).join(", ")}.
        Показываю последние достоверные данные; я буду взывать к ним снова сама.</div>
      <button type="button" class="btn btn-sm" data-slice-action="reload">${icon("refresh")}<span>Обновить сейчас</span></button>
    </div>`;
}

/* Каждое состояние среды требует своего ремонта, поэтому «недоступен» больше не
   единственная надпись: подпись говорит, ЧТО сломано, а стадия — где искать.
   Полный технический текст (stderr, пути) прячем в <details> — он для админа. */
const RUNTIME_STATE = {
  ready: { label: "готов", cls: "ok" },
  not_configured: { label: "не настроен", cls: "warn" },
  executable_missing: { label: "файл не найден", cls: "error" },
  executable_corrupted: { label: "файл повреждён", cls: "error" },
  runtime_dependency_missing: { label: "нет системных библиотек", cls: "error" },
  cli_incompatible: { label: "несовместимый CLI", cls: "error" },
  resources_missing: { label: "нет resources/profiles", cls: "error" },
  version_mismatch: { label: "несовпадение версий", cls: "error" },
  smoke_failed: { label: "пробный слайсинг не прошёл", cls: "error" }
};

export function runtimeHtml(state) {
  const r = state.runtime;
  if (!r) return "";
  const rt = r.runtime || {};
  const ok = rt.available;
  const st = RUNTIME_STATE[rt.state] || { label: rt.state || "неизвестно", cls: ok ? "ok" : "error" };
  const badge = ok
    ? chip(`OrcaSlicer ${esc(rt.detectedVersion || "")} ${esc(st.label)}`, "ok")
    : chip(`OrcaSlicer: ${esc(st.label)}`, st.cls);
  const net = rt.networkIsolated ? `<span class="slice-tag">сеть отключена</span>` : "";

  // Сборка CLI (01.10.01.50) — это унаследованный от BambuStudio номер, он НЕ равен
  // релизу (2.3.0). Показываем оба, чтобы это расхождение больше никого не пугало.
  const build = rt.cliBuild ? `<span class="slice-tag">сборка CLI ${esc(rt.cliBuild)}</span>` : "";
  const smoke = rt.smoke
    ? rt.smoke.ok
      ? `<span class="slice-tag">${icon("check")} проверено слайсингом: ${Math.round((rt.smoke.gcodeBytes || 0) / 1024)} КБ G-code за ${rt.smoke.durationMs} мс</span>`
      : `<span class="slice-tag slice-tag-warn">пробный слайсинг не дал G-code</span>`
    : `<span class="slice-tag">слайсингом не проверено</span>`;

  const detail = rt.detail
    ? `<details class="slice-details"><summary>Техническая причина (для администратора)</summary>
         <pre class="slice-pre">${esc(rt.detail)}</pre></details>`
    : "";
  const err = !ok && rt.error ? `<div class="slice-block">${icon("blocked")}${esc(rt.error)}${detail}</div>` : "";
  const counts = r.profileCounts || {};
  const countRow = `
    <div class="slice-counts">
      ${chip(`активных: ${counts.active ?? 0}`, "ok")}
      ${chip(`карантин: ${counts.quarantined ?? 0}`, "warn")}
      ${chip(`невалидных: ${counts.invalid ?? 0}`, counts.invalid ? "error" : "info")}
    </div>`;

  const missing = (r.missingParents || []).length
    ? `<details class="slice-details"><summary>Не хватает базовых системных профилей (${r.missingParents.length}) — нажмите «Импорт пресетов» или обновите каталог OrcaSlicer</summary>
         <ul class="slice-findings">${r.missingParents.map((p) => `<li class="slice-warn">${icon("warn")}${esc(p)}</li>`).join("")}</ul>
       </details>`
    : "";

  // Покрытие в трёх состояниях: нет профиля вовсе (блокер) ≠ есть только
  // неактивные — карантин/невалидные (предупреждение: активного покрытия нет) ≠
  // активен. Проверять только hasAnyProfile нельзя: принтер с единственным
  // карантинным профилем выглядел бы «покрытым», хотя набор для него не утвердить.
  const targets = (r.coverage || []).filter((c) => c.jobsSupported);
  const observers = (r.coverage || []).filter((c) => c.jobsSupported === false);
  const missingCov = targets.filter((c) => !c.hasAnyProfile);
  const inactiveCov = targets.filter((c) => c.hasAnyProfile && !c.hasActiveProfile);
  const coverage = [
    observers.length ? `<div class="slice-hint">Только наблюдение, профиль не требуется · ${observers.map((c) => esc(c.printerName)).join(", ")}</div>` : "",
    missingCov.length
      ? `<div class="slice-block">${icon("blocked")}Нет профиля принтера для: ${missingCov.map((c) => esc(c.printerName)).join(", ")}</div>`
      : "",
    inactiveCov.length
      ? `<div class="slice-warnbox">${icon("warn")}Только неактивные профили (карантин/невалидные), активного покрытия нет: ${inactiveCov.map((c) => esc(c.printerName)).join(", ")}</div>`
      : ""
  ].join("");

  return `
    <div class="slice-panel slice-runtime">
      <div class="slice-panel-head">
        <b>Среда OrcaSlicer</b>
        ${badge}${net}${build}${smoke}
        <span class="slice-spacer"></span>
      </div>
      ${countRow}
      ${err}
      ${coverage}
      ${missing}
    </div>`;
}

export function profilesHtml(state) {
  const groups = ["machine", "process", "filament"];
  const cols = groups
    .map((type) => {
      const rows = state.profiles.filter((p) => p.type === type);
      // Профилей в каталоге OrcaSlicer десятки, и колонка росла во всю их длину:
      // список получает собственную прокрутку, а число над ним говорит, сколько
      // там всего (иначе видимый «хвост» читался бы как весь набор).
      return `
        <div class="slice-col">
          <div class="slice-col-head">${TYPE_LABEL[type]} <span class="slice-count">${rows.length}</span></div>
          <ul class="slice-list slice-scroll">
            ${rows.map(profileRow).join("") || `<li class="slice-empty">нет профилей</li>`}
          </ul>
        </div>`;
    })
    .join("");
  return `
    <div class="slice-panel">
      <div class="slice-panel-head"><b>Профили</b>
        <button type="button" class="btn btn-sm" data-slice-action="import">Импорт пресетов</button>
      </div>
      <p class="slice-hint">Импорт меняет каталог и может снять утверждение набора. В списке сохранены отдельные ревизии.</p>
      <div class="slice-cols">${cols}</div>
    </div>`;
}

function profileRow(p) {
  const st =
    p.metadata && p.metadata.supersededBy
      ? { label: "заменён", cls: "info" }
      : STATUS[p.status] || { label: p.status, cls: "info" };
  const findings = [...(p.blockers || []), ...(p.warnings || [])];
  const detail = findings.length
    ? `<ul class="slice-findings">
         ${(p.blockers || []).map((b) => `<li class="slice-block-li">${icon("blocked")}${esc(b.message)}</li>`).join("")}
         ${(p.warnings || []).map((w) => `<li class="slice-warn">${icon("warn")}${esc(w.message)}</li>`).join("")}
       </ul>`
    : "";
  return `
    <li class="slice-item" title="${esc(p.logicalId)}">
      <div class="slice-item-head">
        <span class="slice-name">${esc(p.name)}</span>
        ${chip(esc(st.label), st.cls)}
      </div>
      <span class="slice-hint">${esc(revisionHint(p))}</span>
      ${detail}
    </li>`;
}

export function setsHtml(state) {
  if (!state.sets.length) {
    return `<div class="slice-panel"><div class="slice-panel-head"><b>Наборы профилей</b></div>
      <div class="slice-empty">Наборов пока нет, Владыка. Соблаговолите создать первый ниже.</div></div>`;
  }
  const rows = state.sets.map(setRow).join("");
  return `<div class="slice-panel"><div class="slice-panel-head"><b>Наборы профилей</b></div>
    <ul class="slice-list">${rows}</ul></div>`;
}

function setRow(s) {
  const v = VALIDATION[s.validation] || { label: s.validation, cls: "info" };
  // Причина, по которой утвердить нельзя, доступна не только как title (мышь), но и
  // как aria-label — скринридер прочитает её на disabled-кнопке.
  const blockedReason = "Утвердить нельзя: есть блокеры — устраните их и обновите набор";
  // Профили набора каталог с тех пор разрешает иначе: утвердить его заново нельзя,
  // а перейти на новые настройки — только через обновлённый набор (прежний,
  // если утверждён, продолжает резать утверждёнными настройками).
  const superseded = (s.warnings || []).some((w) => w.code === "profile_superseded");
  const supersededReason = "Профили набора обновились в каталоге — создайте обновлённый набор и утвердите его";
  const approved = s.approved
    ? chip("утверждён", "ok")
    : `<button type="button" class="btn btn-sm" data-slice-action="approve" data-id="${esc(s.id)}"${
        s.validation === "blocked"
          ? ` disabled title="${esc(blockedReason)}" aria-label="${esc(blockedReason)}"`
          : superseded
            ? ` disabled title="${esc(supersededReason)}" aria-label="${esc(supersededReason)}"`
            : ""
      }>Утвердить</button>`;
  const successor = superseded
    ? `<button type="button" class="btn btn-sm" data-slice-action="successor" data-id="${esc(s.id)}">${icon("refresh")}<span>Создать обновлённый набор</span></button>`
    : "";
  const blockers = (s.blockers || []).map((b) => `<li class="slice-block-li">${icon("blocked")}${esc(b.message)}</li>`).join("");
  const warnings = (s.warnings || []).map((w) => `<li class="slice-warn">${icon("warn")}${esc(w.message)}</li>`).join("");
  const target = s.printerId ? `принтер ${esc(s.printerId)}` : s.printerClass ? `класс ${esc(s.printerClass)}` : "—";
  return `
    <li class="slice-item">
      <div class="slice-item-head">
        <span class="slice-name">${esc(s.name)}</span>
        ${chip(esc(v.label), v.cls)} <span class="slice-tag">${target}</span>
        <span class="slice-spacer"></span>
        ${successor}
        ${approved}
      </div>
      ${blockers || warnings ? `<ul class="slice-findings">${blockers}${warnings}</ul>` : ""}
    </li>`;
}

function revisionHint(p) {
  const date = p.createdAt?.slice(0, 10).split("-").reverse().join(".");
  return [date, p.source, p.id?.replace(/^prof_/, "").slice(0, 8)].filter(Boolean).join(" · ");
}

export function createSetHtml(state) {
  const draft = state.editor || {};
  const preview = state.preview;
  const { printers, classes } = targetOptions((state.runtime?.coverage || []).filter((c) => c.jobsSupported));
  const byClass = classes.length > 0 && draft.targetType === "class";
  const hasTarget = byClass ? classes.includes(draft.printerClass) : printers.some((p) => p.printerId === draft.printer);
  const choose = (value, label, current) =>
    `<option value="${esc(value)}"${value === current ? " selected" : ""}>${esc(label)}</option>`;
  const missing = [];
  const reasons = [];
  const fields = Object.entries(TYPE_LABEL).map(([type, label]) => {
    const profiles = state.profiles.filter((p) => p.type === type && !p.metadata?.supersededBy);
    const counts = new Map();
    for (const { name } of profiles) counts.set(name, (counts.get(name) || 0) + 1);
    if (!profiles.some((p) => p.status === "active")) missing.push(label.toLowerCase());
    const options = profiles.map((p) => {
      const reason = p.status !== "active" ? statusLabel(p.status) : preview?.unavailable[p.id];
      const title = counts.get(p.name) > 1 ? `${p.name} · ${revisionHint(p)}` : p.name;
      if (reason) reasons.push(`<li>${esc(title)} — ${esc(reason)}</li>`);
      return `<option value="${esc(p.id)}"${p.id === draft[type] ? " selected" : ""}${reason ? ' disabled' : ""}>
        ${esc(title)}${reason ? ` · ${esc(reason)}` : ""}
      </option>`;
    }).join("");
    const enabled = hasTarget && preview && (type === "machine" || (draft.machine && !preview.unavailable[draft.machine]));
    return `<label>${type === "machine" ? "Профиль принтера" : label}
      <select name="${type}" required${enabled ? "" : " disabled"}><option value="">Выберите профиль</option>${options}</select></label>`;
  }).join("");
  const block = createSetBlockReason(printers, missing) || state.previewError;
  const findings = [...(preview?.blockers || []), ...(preview?.warnings || [])];
  return `
    <form class="slice-panel slice-form" data-slice-form="create-set">
      <div class="slice-panel-head"><b>Новый набор</b></div>
      <fieldset class="slice-target">
        <legend>Цель набора</legend>
        ${classes.length ? `
          <label class="slice-target-opt"><input type="radio" name="targetType" value="printer"${byClass ? "" : " checked"} /> Принтер</label>
          <label class="slice-target-opt"><input type="radio" name="targetType" value="class"${byClass ? " checked" : ""} /> Класс</label>` : ""}
        ${byClass
          ? `<label>Класс принтеров<select name="printerClass" required><option value="">Выберите класс</option>
            ${classes.map((c) => choose(c, c, draft.printerClass)).join("")}</select></label>`
          : `<label>Целевой принтер<select name="printer" required><option value="">Выберите принтер</option>
            ${printers.map((p) => choose(p.printerId, p.printerName, draft.printer)).join("")}</select></label>`}
      </fieldset>
      <div class="slice-grid">${fields}</div>
      ${reasons.length ? `<details class="slice-details"><summary>Почему недоступны профили (${reasons.length})</summary>
        <ul class="slice-findings">${reasons.join("")}</ul></details>` : ""}
      <label>Имя набора<input type="text" name="name" value="${esc(draft.name || "")}" required placeholder="K2 · PETG · 0,4 мм" /></label>
      <div role="status">
        ${block ? `<div class="slice-block">${esc(block)}</div>`
          : hasTarget && !preview ? '<div class="slice-hint">Проверяю совместимость…</div>'
          : '<div class="slice-hint">Выберите активные профили. Новый набор нужно утвердить отдельно.</div>'}
        ${findings.map((f) => `<div class="slice-warn">${esc(f.message)}</div>`).join("")}
      </div>
      <div class="sch-edit-actions">
        <button type="submit" class="btn btn-primary btn-sm"${!block && hasTarget && preview?.canCreate ? "" : " disabled"}>Создать набор</button>
      </div>
    </form>`;
}

export function variantsHtml(state) {
  if (!state.variants.length) return "";
  const names = artifactNames(state.items);
  const rows = state.variants.map((v) => variantRow(state, v, names)).join("");
  // aria-live: смена статусов (в очереди → слайсинг… → готово/ошибка) объявляется
  // скринридером без перефокусировки. Список нарезок накапливается за всё время
  // работы фермы, поэтому — с ограниченной высотой и своей прокруткой.
  return `<div class="slice-panel"><div class="slice-panel-head"><b>Варианты слайсинга</b>
      <span class="slice-hint">${state.variants.length} · новые сверху</span></div>
    <ul class="slice-list slice-scroll" role="status" aria-live="polite">${rows}</ul></div>`;
}

function variantRow(state, v, names, current = false) {
  const model = names.get(v.sourceArtifactId) || shortId(v.sourceArtifactId);
  const st = VARIANT_STATE[v.state] || { label: v.state, cls: "info" };

  // Прослеживаемость: что именно нарезалось, из какого набора и на какой принтер —
  // а не только короткий ID.
  const target = v.targetPrinterId
    ? printerName(state, v.targetPrinterId)
    : v.targetPrinterClass
      ? `класс «${esc(v.targetPrinterClass)}»`
      : "любой совместимый принтер";
  const facts = `
    <div class="slice-facts">
      <span>Модель: ${esc(model)}</span>
      <span>Набор: ${esc(setName(state, v.profileSetId))}</span>
      <span>Принтер: ${esc(target)}</span>
    </div>`;

  const meta = [];
  if (v.orcaEtaS != null) meta.push(`Время печати (по OrcaSlicer): ${fmtDuration(v.orcaEtaS)}`);
  if (v.filamentG != null) meta.push(`Расход филамента: ${v.filamentG} г`);
  if (v.dimensions && v.dimensions.size) meta.push(`Габариты: ${fmtSize(v.dimensions.size)}`);
  const metaRow = meta.length ? `<div class="slice-meta">${meta.map((m) => `<span>${esc(m)}</span>`).join("")}</div>` : "";

  // Выходной G-code показываем только у готового варианта: у заблокированного или
  // ошибочного output относится к прошлой попытке (при повторе он сбрасывается).
  const out =
    v.state === "ready" && v.outputArtifactId
      ? `<div class="slice-out">Готовый G-code: <code>${esc(v.outputArtifactId)}</code></div>`
      : v.state === "ready"
        ? // Нарезка была, а её файл удалён в разделе загрузок. Без этой строки
          // вариант выглядел бы «готов», но молча не давал бы ни файла, ни
          // кнопки «в очередь» — состояние без объяснения. Нарезать заново можно.
          `<div class="slice-block">${icon("warn")}Нарезанный файл удалён — вариант больше ничего не даёт. Нарежьте заново.</div>`
        : "";

  // Рендерим И предупреждения (cache-hit, неполный анализ), И блокеры — раньше
  // warnings терялись, и было не видно, что результат переиспользован из кэша.
  const warnings = (v.warnings || []).map((w) => `<li class="slice-warn">${icon("warn")}${esc(w.message)}</li>`).join("");
  const blockers = (v.blockers || []).map((b) => `<li class="slice-block-li">${icon("blocked")}${esc(b.message)}</li>`).join("");
  const findings = blockers || warnings ? `<ul class="slice-findings">${blockers}${warnings}</ul>` : "";

  const err = v.error && (v.state === "failed" || v.state === "blocked") ? `<div class="slice-block">${icon("blocked")}${esc(v.error)}</div>` : "";

  const when = fmtWhen(v.endedAt || v.updatedAt || v.createdAt);
  const timeRow = when ? `<div class="slice-when">Обновлено: ${esc(when)}</div>` : "";

  // Повторить можно и готовый вариант, у которого не осталось файла: сервер
  // сбрасывает результат прошлой попытки и ставит вариант в очередь заново.
  const rerunnable = v.state === "failed" || v.state === "blocked" || (v.state === "ready" && !v.outputArtifactId);
  const rerun = rerunnable
    ? `<button type="button" class="btn btn-sm" data-slice-action="rerun" data-id="${esc(v.id)}"${state.runtime?.runtime?.available === false ? " disabled" : ""}>${icon("refresh")}<span>Повторить нарезку</span></button>`
    : "";
  return `
    <li class="slice-item">
      <div class="slice-item-head">
        <span class="slice-name" title="ID варианта: ${esc(v.id)}">${esc(model)}</span>
        ${chip(esc(st.label), st.cls, st.pulse)}
        <span class="slice-spacer"></span>
        ${rerun}
      </div>
      ${current ? "" : facts}${metaRow}${current && v.outputArtifactId ? "" : out}${err}${findings}
      ${current ? "" : timeRow}${promoteHtml(state, v, current)}
    </li>`;
}

/* «Добавить в очередь» — переход от готового слайса к исполнимому заданию.
   Показываем ровно то, что оператор должен видеть перед решением: материал,
   сопло, размер результата, статус анализа G-code и состояние продвижения.
   Кнопка активна только для варианта, который сервер действительно примет;
   сервер всё равно перепроверяет — это подсказка, а не разрешение. */
/* Состояния задания словами оператора — «в очереди: COMPLETED» о напечатанной
   детали было неправдой в каждом слове. */
const TASK_STATE_LABEL = {
  DRAFT: "черновик",
  QUEUED: "в очереди",
  PLANNED: "в плане",
  ASSIGNED: "назначено на принтер",
  DISPATCHING: "запускается",
  PRINTING: "печатается",
  NEEDS_REVIEW: "на проверке",
  COMPLETED: "напечатано",
  FAILED: "печать не удалась",
  CANCELLED: "отменено"
};
const FINISHED_TASK = new Set(["COMPLETED", "FAILED", "CANCELLED"]);
/* Состояния, в которых задание ещё принимает слайс (как promotion на сервере). */
const PREPARABLE_TASK = new Set(["DRAFT", "QUEUED", "PLANNED", "NEEDS_REVIEW"]);

export function promoteHtml(state, v, current = false) {
  if (v.state !== "ready" || !v.outputArtifactId) return "";

  // Последнее задание, собранное из этого варианта (повтор печати делает копию
  // варианта, так что здесь — само исходное задание).
  const promotedTask = (state.tasks || []).filter((t) => t.sliceVariantId === v.id).at(-1);
  const output = (state.outputs || []).find((a) => a.artifact && a.artifact.id === v.outputArtifactId);
  const analysis = output && output.analysis;

  const details = [];
  if (analysis && analysis.material) details.push(`Материал: ${analysis.material}`);
  if (analysis && analysis.nozzleDiameterMm != null) details.push(`Сопло: ${analysis.nozzleDiameterMm} мм`);
  if (output && output.artifact && output.artifact.sizeBytes != null) {
    details.push(`Размер файла: ${fmtBytes(output.artifact.sizeBytes)}`);
  }
  const detailRow = details.length
    ? `<div class="slice-meta">${details.map((d) => `<span>${esc(d)}</span>`).join("")}</div>`
    : "";

  // Честный статус анализа выходного файла: без завершённого schedulable-анализа
  // продвижение запрещено, и мы объясняем это, а не просто гасим кнопку.
  const analysisReady = variantPromotable(v, analysis);
  const analysisChip = !analysis
    ? chip("анализ G-code: нет", "warn")
    : analysis.state !== "ready"
      ? chip(`анализ G-code: ${esc(analysis.state)}`, "info", true)
      : analysisReady
        ? chip("анализ G-code: пройден", "ok")
        : chip(`анализ G-code: ${esc(analysis.verdict || "не пройден")}`, "error");

  const outBlockers = ((analysis && analysis.blockers) || [])
    .map((b) => `<li class="slice-block-li">${icon("blocked")}${esc(b.message)}</li>`)
    .join("");
  const outWarnings = ((analysis && analysis.warnings) || [])
    .map((w) => `<li class="slice-warn">${icon("warn")}${esc(w.message)}</li>`)
    .join("");
  const outFindings = outBlockers || outWarnings
    ? `<ul class="slice-findings">${outBlockers}${outWarnings}</ul>`
    : "";

  const disabled = analysisReady ? "" : ' disabled title="Выходной файл не прошёл проверку анализа"';
  const label = (t) => esc(TASK_STATE_LABEL[t.state] || t.state);

  if (promotedTask && FINISHED_TASK.has(promotedTask.state)) {
    // Печать закрыта — она история. Тот же проверенный G-code можно напечатать
    // снова НОВОЙ печатью; закрытое задание сервер не трогает.
    return `
      <div class="slice-promote">
        ${detailRow}
        <div class="slice-meta">${analysisChip} ${chip(label(promotedTask), promotedTask.state === "COMPLETED" ? "ok" : "mute")}</div>
        <div class="slice-out">Задание: <code>${esc(promotedTask.title)}</code></div>
        ${outFindings}
        <button type="button" class="btn btn-primary btn-sm" data-slice-action="reprint-task"
          data-id="${esc(promotedTask.id)}"${disabled}>${icon("refresh")}<span>В очередь ещё раз с тем же файлом</span></button>
      </div>`;
  }

  if (promotedTask) {
    if (current) {
      return `<div class="slice-promote">
        <div class="slice-meta">${analysisChip} ${chip(label(promotedTask), "ok")}</div>
        ${outFindings}
        <div class="np-row">
          <button type="button" class="btn btn-sm" data-act="task" data-task="${esc(promotedTask.id)}">Карточка задания</button>
          <button type="button" class="btn btn-primary btn-sm" data-slice-action="open-launch" data-task="${esc(promotedTask.id)}"
            data-printer="${esc(v.targetPrinterId || "")}">Открыть проверку запуска</button>
        </div></div>`;
    }
    // Состояние продвижения сохраняется на сервере, поэтому переживает F5.
    return `
      <div class="slice-promote">
        ${detailRow}
        <div class="slice-meta">${analysisChip} ${chip(label(promotedTask), "ok")}</div>
        <div class="slice-out">Задание: <code>${esc(promotedTask.title)}</code>
          — файл <code>${esc(promotedTask.onDeviceFile || "—")}</code></div>
        <button type="button" class="btn btn-sm" data-goto="scheduler">${icon("arrowRight")}<span>Перейти к очереди</span></button>
      </div>`;
  }

  // Своё задание варианта уже не примет слайс (закрыто или печатает другим) —
  // готовый G-code печатается новой печатью, без повторной нарезки.
  const owner = (state.tasks || []).find((t) => t.id === v.taskId);
  if (owner && !PREPARABLE_TASK.has(owner.state)) {
    return `
      <div class="slice-promote">
        ${detailRow}
        <div class="slice-meta">${analysisChip} ${chip(`задание: ${label(owner)}`, "mute")}</div>
        ${outFindings}
        <button type="button" class="btn btn-primary btn-sm" data-slice-action="reprint-variant"
          data-id="${esc(v.id)}"${disabled}>${icon("refresh")}<span>Новое задание с этим файлом</span></button>
      </div>`;
  }

  return `
    <div class="slice-promote">
      ${detailRow}
      <div class="slice-meta">${analysisChip}</div>
      ${outFindings}
      <button type="button" class="btn btn-primary btn-sm"
        data-slice-action="promote" data-id="${esc(v.id)}"${disabled}>${icon("plus")}<span>Добавить в очередь</span></button>
    </div>`;
}

/* ── Исполнение: подготовка файла → проверка → запуск ──────────
   Разделяем «запланировано», «файл готов» и «разрешено к запуску» явно —
   оператор не должен догадываться, на каком шаге стоит задание. */
export function executionHtml(state) {
  const rows = state.assignments || [];
  if (!rows.length) return "";
  const items = rows.map((row) => assignmentRow(state, row)).join("");
  return `<div class="slice-panel"><div class="slice-panel-head"><b>Исполнение</b></div>
    <ul class="slice-list" role="status" aria-live="polite">${items}</ul></div>`;
}

// Only VERIFIED is startable — every other state is shown as what it is, never
// as "probably ready". FAILED (the transfer died), INVALID (the bytes there are
// not the artifact's) and STALE (valid, for a job we would no longer print) are
// deliberately distinct: they tell the operator what to do next.
const DEVICE_STATE = {
  NOT_PRESENT: { label: "файла нет на принтере", cls: "warn" },
  UPLOADING: { label: "загрузка…", cls: "info", pulse: true },
  PRESENT_UNVERIFIED: { label: "файл есть, не сверен", cls: "warn" },
  VERIFIED: { label: "файл сверен", cls: "ok" },
  INVALID: { label: "файл на принтере не совпал", cls: "error" },
  FAILED: { label: "перенос не удался", cls: "error" },
  STALE: { label: "файл устарел — подготовьте заново", cls: "warn" }
};

function assignmentRow(state, row) {
  const a = row.assignment;
  const dev = row.deviceArtifact;
  const devState = dev ? DEVICE_STATE[dev.state] || { label: dev.state, cls: "info" } : null;

  const facts = [
    `Принтер: ${esc(printerName(state, a.printerId))}`,
    `Источник: ${a.source === "plan" ? "план" : a.source === "manual" ? "оператор" : "прямой запуск"}`,
    a.binding.expectedRemotePath ? `Файл: ${esc(a.binding.expectedRemotePath)}` : null,
    a.binding.material ? `Материал: ${esc(a.binding.material)}` : null,
    a.binding.nozzleMm != null ? `Сопло: ${a.binding.nozzleMm} мм` : null,
    a.binding.etaS != null ? `Время печати: ${fmtDuration(a.binding.etaS)}` : null
  ].filter(Boolean);

  const stale = a.invalidatedAt
    ? `<div class="slice-block">${icon("blocked")}Назначение устарело${a.invalidatedReason ? `: ${esc(a.invalidatedReason)}` : ""}.
         Требуется перепланирование.</div>`
    : "";

  // Ручной перенос — единственный честный режим для адаптеров без загрузки:
  // показываем точный путь и требуем именное подтверждение.
  const manual =
    dev && dev.transferMode === "manual_file_transfer" && !row.fileReady
      ? `<div class="slice-block">Адаптер принтера не умеет загружать файлы. Скопируйте
           <code>${esc(dev.remotePath)}</code> на принтер вручную и подтвердите перенос.</div>`
      : "";

  const verification = dev && dev.verification
    ? `<span class="slice-tag">проверка: ${esc(dev.verification)}</span>`
    : "";

  /* Действие строки. Две вещи здесь сознательны:

     1. «Запустить» ведёт в ТО ЖЕ окно запуска, что и кнопка в очереди, а не
        дёргает POST /assignments/:id/start напрямую. Прямой вызов пропускал
        предпросмотр, выбор принтера и физические подтверждения: сервер всё
        равно проверял всё сам и отвечал 409 со списком инвариантов — оператор
        получал отказ вместо объяснения. Пользовательский путь запуска ровно
        один, и он проходит через LaunchService.
     2. При неразрешённой попытке кнопки запуска нет вовсе: nextAction=resolve
        приходит с backend, который единственный видит run. Раньше здесь стояло
        зелёное «Запустить» просто потому, что файл на принтере VERIFIED. */
  let action = "";
  if (a.invalidatedAt) action = "";
  else if (row.nextAction === "prepare-file") {
    action = `<button type="button" class="btn btn-sm" data-slice-action="prepare-file" data-id="${esc(a.id)}">${icon("upload")}<span>Подготовить файл</span></button>`;
  } else if (row.nextAction === "confirm-file") {
    action = `<button type="button" class="btn btn-sm" data-slice-action="confirm-file" data-id="${esc(a.id)}">${icon("check")}<span>Файл перенесён</span></button>`;
  } else if (row.nextAction === "resolve") {
    action = `<button type="button" class="btn btn-sm" data-slice-action="resolve-launch" data-task="${esc(a.taskId)}">Запуск не подтверждён — разобраться</button>`;
  } else if (row.nextAction === "start") {
    action = `<button type="button" class="btn btn-primary btn-sm" data-slice-action="open-launch" data-task="${esc(a.taskId)}">${icon("play")}<span>Запустить</span></button>`;
  }

  return `
    <li class="slice-item">
      <div class="slice-item-head">
        <span class="slice-name" title="Назначение ${esc(a.id)}">${esc(taskTitle(state, a.taskId))}</span>
        ${chip(esc(a.state), a.state === "ACTIVE" ? "ok" : "info")}
        ${devState ? chip(esc(devState.label), devState.cls, devState.pulse) : chip("файл не готовился", "warn")}
        ${verification}
        <span class="slice-spacer"></span>
        ${action}
      </div>
      <div class="slice-facts">${facts.map((f) => `<span>${f}</span>`).join("")}</div>
      ${manual}${stale}
      ${dev && dev.lastError ? `<div class="slice-block">${icon("blocked")}${esc(dev.lastError)}</div>` : ""}
    </li>`;
}

function taskTitle(state, id) {
  const t = (state.tasks || []).find((x) => x.id === id);
  return t ? t.title : shortId(id);
}

export function newSliceHtml(state) {
  const flow = slicingFlow(state);
  const { item, printer, set, kind, recipes, hold, variant } = flow;
  const next = item?.status?.next;
  const printers = printerChoices(state.runtime?.coverage, state.sets, kind);
  const select = (name, label, value, options, prompt, disabled = false) =>
    `<label>${label}<select name="${name}" required${disabled ? " disabled" : ""}>
      <option value="">${prompt}</option>
      ${options.map(([id, text]) => `<option value="${esc(id)}"${value === id ? " selected" : ""}>${esc(text)}</option>`).join("")}
    </select></label>`;
  const names = artifactNames(state.items);
  const files = [...names];
  const upload = `<button type="button" class="btn btn-sm" data-goto="uploads">${icon("upload")}<span>Загрузить файл</span></button>`;
  const missing = !item && state.selection.artifactId && !state.errors.includes("модели");
  const fields = files.length ? `
    <div class="slice-grid">
      ${select("artifactId", "Файл", item?.artifact.id, files, "Выберите файл")}
      ${select("printerId", "Принтер", printer?.printerId, printers.map((p) => [p.printerId, p.name]), "Выберите принтер", !item)}
      ${flow.skipSlicing ? "" : select("profileSetId", "Утверждённый набор", set?.id,
        recipes.map((s) => [s.id, s.name]), printer && !recipes.length ? "Нет подходящего набора" : "Выберите набор", !printer || !recipes.length)}
    </div>` : "";
  let action;
  if (!item) {
    const hint = missing ? "Выбранного файла больше нет в библиотеке. Выберите другой или загрузите его заново."
      : files.length ? "Выберите модель или готовый файл."
      : state.errors.includes("модели") ? "Не удалось получить список файлов." : "В библиотеке пока нет файлов.";
    action = `<span class="${missing ? "slice-warn" : "slice-hint"}" role="status">${hint}</span>${upload}`;
  } else if (hold || !kind) {
    action = `<span class="slice-hint">${esc(hold?.text || "Проверьте анализ файла в «Загрузке».")}</span>
      ${hold?.kind === "wait" ? "" : `<button type="button" class="btn btn-primary btn-sm" data-goto="uploads" data-artifact-id="${esc(item.artifact.id)}">${esc(next?.label || "Открыть файл")}</button>`}`;
  } else if (!printers.length) {
    action = '<span class="slice-warn">Нет принтеров с поддержкой печати.</span>';
  } else if (flow.skipSlicing) {
    const queued = flow.taskId;
    action = queued
      ? `<span class="slice-hint">В очереди. Печать не запущена.</span>
         <button type="button" class="btn btn-primary btn-sm" data-slice-action="open-launch" data-task="${esc(queued)}" data-printer="${esc(printer?.printerId || "")}"${printer ? "" : " disabled"}>Открыть проверку запуска</button>`
      : `<span class="slice-hint">Файл уже нарезан. Печать запускается отдельно.</span>
         <button type="button" class="btn btn-primary btn-sm" data-slice-action="enqueue"${printer && next?.kind === "enqueue" && next.taskId ? "" : " disabled"}>Добавить в очередь</button>`;
  } else if (printer && !recipes.length) {
    action = `<span class="slice-warn">Для этого принтера нет утверждённого набора.</span>
      <button type="button" class="btn btn-sm" data-slice-action="new-set">Создать набор</button>`;
  } else {
    const down = state.runtime?.runtime?.available === false;
    action = down && !variant?.outputArtifactId
      ? `<span class="slice-block">OrcaSlicer недоступен. ${esc(state.runtime.runtime.error || "Откройте диагностику.")}</span>` : "";
    if (!variant || !set) {
      action += `<button type="submit" class="btn btn-primary btn-sm"${!set || down ? " disabled" : ""}>${icon("slice")}<span>Нарезать</span></button>`;
    }
  }
  const plate = item?.status?.plates?.selectedIndex;
  return `
    <form class="slice-panel slice-form slice-prepare" data-slice-form="slice">
      <div class="slice-panel-head"><b>Подготовка печати</b>
        <button type="button" class="btn btn-sm" data-slice-action="reload">${icon("refresh")}<span>Обновить</span></button>
      </div>
      ${fields}
      ${plate == null ? "" : `<span class="slice-hint">Выбрана пластина №${esc(plate)}</span>`}
      ${kind === "model" && !flow.skipSlicing ? projectSettingsNote(item) : ""}
      ${action ? `<div class="np-row">${action}</div>` : ""}
      ${state.sliceError ? `<div role="alert" class="slice-block">${esc(state.sliceError)}</div>` : ""}
    </form>
    ${item && variant && set && !hold ? `<div class="slice-panel slice-current" role="status">
      <div class="slice-panel-head"><b>Результат</b></div>
      <ul class="slice-list">${variantRow(state, variant, names, true)}</ul></div>` : ""}`;
}

/* Дружелюбные имена вместо голых ID — из уже загруженного state. */
function setName(state, id) {
  const s = state.sets.find((x) => x.id === id);
  return s ? s.name : shortId(id);
}
function printerName(state, id) {
  const cov = (state.runtime && state.runtime.coverage) || [];
  const c = cov.find((x) => x.printerId === id);
  return c ? c.printerName : id;
}

function fmtSize(size) {
  if (!Array.isArray(size)) return "—";
  return size.map((n) => Math.round(n * 10) / 10).join(" × ") + " мм";
}

function shortId(id) {
  return String(id).replace(/^slc_/, "").slice(0, 8);
}
