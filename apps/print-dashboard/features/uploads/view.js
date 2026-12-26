/* ── Раздел «Загрузка и анализ»: view ──────────────────────────
   Чистая разметка элементов списка загрузок: item → HTML-строка.
   Никакого состояния и сети — контроллер (controller.js) владеет моделью
   и вызывает эти функции при отрисовке. */

import { esc } from "../../util.js";
import { chip } from "../../shared/chips.js";
import { fmtBytes, fmtDuration } from "../../shared/format.js";
import { icon } from "../../shared/icons.js";
import { platesHtml } from "./plates.js";

const VERDICT = {
  schedulable: { label: "готово к планированию", cls: "ok" },
  needs_preparation: { label: "нужна подготовка (слайсинг)", cls: "info" },
  needs_input: { label: "нужны данные", cls: "warn" },
  review: { label: "на проверку", cls: "warn" },
  blocked: { label: "заблокировано", cls: "error" }
};

const STATE_LABEL = {
  pending: "в очереди на анализ",
  running: "анализируется…",
  ready: "анализ завершён",
  failed: "ошибка анализа"
};

/* Одна карточка списка загрузок. `detailsOpen` — раскрыта ли таблица свойств
   этого файла: при десятках моделей развёрнутые свойства у каждой растягивали
   раздел на тысячи пикселей, поэтому по умолчанию они свёрнуты (см. controller),
   а имя, статус, вердикт, находки и действия остаются на виду всегда. */
export function itemHtml(item, { detailsOpen = false, plateView = null, displayName } = {}) {
  const a = item.analysis;
  const format = a?.detectedFormat || guessFormat(item.name);
  const badge = statusBadge(item);
  const size = fmtBytes(item.sizeBytes);

  const progressBar =
    item.stage === "uploading"
      ? `<div class="upload-progress"><span style="width:${Math.round(item.progress * 100)}%"></span></div>
         <div class="upload-pct">${Math.round(item.progress * 100)}%</div>`
      : "";

  const analysisBlock =
    a && (a.state === "ready" || a.state === "failed")
      ? analysisHtml(item, a, detailsOpen, plateView)
      : "";
  const errorBlock =
    item.stage === "error"
      ? `<div class="upload-error">${esc(item.error || "ошибка загрузки")}</div>`
      : "";

  const dedup = item.blobExisted
    ? `<span class="upload-tag" title="Идентичное содержимое уже было загружено">blob уже существовал</span>`
    : "";

  return `
    <li class="upload-item" data-upload="${esc(item.key)}">
      <div class="upload-head">
        <div class="upload-name" title="${esc(displayName || item.name)}">
          <span class="upload-fmt fmt-${esc(format)}">${esc(fmtFormatLabel(format))}</span>
          <b>${esc(displayName || item.name)}</b>
          <span class="upload-size">${esc(size)}</span>
          ${dedup}
        </div>
        <div class="upload-head-side">
          ${badge}
          ${removeButtonHtml(item)}
        </div>
      </div>
      ${progressBar}
      ${errorBlock}
      ${analysisBlock}
    </li>`;
}

/* Кнопка удаления файла — единственное необратимое действие карточки.
 *
 * Три облика, потому что за ними три разные вещи:
 *   • у карточки без артефакта (загрузка не дошла до сервера) удалять на
 *     сервере нечего — она просто убирается из списка;
 *   • пока файл держит что-то непреодолимое (идёт печать, байты уезжают на
 *     принтер, работает слайсер), backend откажет; кнопка погашена, а причина —
 *     та же строка, которую вернул бы отказ, — стоит в подсказке, чтобы не
 *     заставлять оператора выяснять это нажатием;
 *   • если файл держат только задания планировщика, сервер готов отменить их
 *     вместе с ним и присылает их списком: кнопка живая, подсказка называет
 *     задания, а не запрет;
 *   • свободный файл получает живую кнопку; подтверждение — в контроллере.
 * Идёт последним в строке заголовка: рядом со статусом, но после него —
 * сначала читают, что с файлом, и только потом решают его судьбу. */
function removeButtonHtml(item) {
  if (!item.artifact) {
    if (item.stage !== "error") return "";
    return `<button type="button" class="btn btn-sm btn-icon" data-upload-dismiss="${esc(item.key)}"
      title="Убрать из списка" aria-label="Убрать «${esc(item.name)}» из списка">${icon("cross")}</button>`;
  }
  // Пока анализ идёт, файл читает worker — предлагать его удаление нечестно:
  // сервер откажет. Это правило раздела, а не копия серверного: оно лишь не
  // показывает действие, пока с файлом ещё идёт работа.
  const analysing = item.analysis?.state === "pending" || item.analysis?.state === "running";
  const blocker = analysing ? "файл ещё анализируется" : item.deletionBlocker;
  // Занятость, которую сервер готов снять сам, — не повод гасить кнопку: он уже
  // назвал задания, которые отменит вместе с файлом (`deletionCascade`).
  // Погашенная кнопка здесь оставляла оператора в тупике — причина отказа есть,
  // а убрать её из этого раздела нечем. Кнопка остаётся живой, а в подсказке —
  // не «нельзя», а что именно уйдёт; окно подтверждения перечислит поимённо.
  const cascade = analysing ? [] : item.deletionCascade || [];
  if (blocker && cascade.length === 0) {
    return `<button type="button" class="btn btn-sm btn-icon" disabled
      title="${esc(`Удалить нельзя: ${blocker}`)}"
      aria-label="${esc(`Удалить «${item.name}» нельзя: ${blocker}`)}">${icon("trash")}</button>`;
  }
  if (cascade.length > 0) {
    const what = cascade.map((t) => `«${t.title}»`).join(", ");
    const hint = `Удалить файл и отменить ${cascade.length === 1 ? "задание" : "задания"} ${what}`;
    return `<button type="button" class="btn btn-sm btn-icon btn-danger" data-delete-artifact="${esc(item.artifact.id)}"
      title="${esc(hint)}" aria-label="${esc(`${hint} («${item.name}»)`)}">${icon("trash")}</button>`;
  }
  return `<button type="button" class="btn btn-sm btn-icon btn-danger" data-delete-artifact="${esc(item.artifact.id)}"
    title="Удалить файл" aria-label="Удалить файл «${esc(item.name)}»">${icon("trash")}</button>`;
}

function statusBadge(item) {
  const a = item.analysis;
  if (item.stage === "uploading") return chip("загрузка", "info", true);
  if (item.stage === "error") return chip("ошибка загрузки", "error");
  if (!a) return chip("сохранение…", "info", true);
  if (a.state === "pending") return chip(STATE_LABEL.pending, "info", true);
  if (a.state === "running") return chip(STATE_LABEL.running, "info", true);
  if (a.state === "failed") return chip("ошибка анализа", "error");
  const v = VERDICT[a.verdict] || { label: a.verdict || "готово", cls: "info" };
  // Fallback-метка приходит с сервера (verdict) — экранируем; табличные статичны.
  return chip(esc(v.label), v.cls);
}

function analysisHtml(item, a, detailsOpen, plateView) {
  if (a.state === "failed") {
    return `
      <div class="upload-analysis">
        <div class="upload-error">Анализ не удался — досадная оплошность: ${esc(a.error || "неизвестная ошибка")}</div>
        <div class="upload-actions">
          <button type="button" class="btn btn-sm" data-reanalyze="${esc(item.artifact.id)}">${icon("refresh")}<span>Повторить анализ</span></button>
        </div>
      </div>`;
  }

  const rows = metaRows(a, item);
  const warns = (a.warnings || []).map((w) => findingHtml(w, "upload-warn", "warn")).join("");
  const blocks = (a.blockers || []).map((b) => findingHtml(b, "upload-block", "blocked")).join("");

  // Порядок намеренный: сначала вердикт и находки (почему файл нельзя печатать),
  // потом — ЧТО ДЕЛАТЬ ДАЛЬШЕ, и только затем таблица свойств. Свойства нужны
  // при разборе, находки — всегда, а следующий шаг — это то, ради чего оператор
  // вообще смотрит на карточку.
  return `
    <div class="upload-analysis">
      ${verdictNote(a)}
      ${warns || blocks ? `<ul class="upload-findings">${blocks}${warns}</ul>` : ""}
      ${reviewHtml(item)}
      ${nextActionHtml(item)}
      ${scaleHtml(item)}
      ${platesHtml(item, { viewIndex: plateView })}
      ${
        rows
          ? `<details class="upload-details" data-upload-details${detailsOpen ? " open" : ""}>
               <summary>Свойства файла</summary>
               <dl class="upload-meta">${rows}</dl>
             </details>`
          : ""
      }
      ${taskHtml(item)}
    </div>`;
}

/* ── Следующий шаг ──────────────────────────────────────────────

   Единственное место, где карточка отвечает на вопрос «и что теперь?».
   Раньше ответа не было вовсе: загруженный G-code проходил анализ, получал
   зелёный вердикт «готово к планированию» — и на этом всё заканчивалось. В
   интерфейсе не существовало действия, которое сдвинуло бы его к принтеру:
   очередь пополнялась только через слайсинг, а у уже нарезанного файла
   слайсить нечего.

   Решение о том, ЧТО именно является следующим шагом, принимает сервер
   (`status.next` из GET /api/print/artifacts) — оно зависит от вердикта,
   подтверждений и состояния задания, и второй его копии в браузере быть не
   должно. Здесь только отрисовка. */
function nextActionHtml(item) {
  const next = item.status?.next;
  if (!next) return "";
  // «Ждём» рисуется значком статуса в шапке — вторая строка о том же лишняя.
  if (next.kind === "wait") return "";

  const button = ACTION_BUTTON[next.kind];
  const control =
    button && next.actionable && item.artifact
      ? `<button type="button" class="btn btn-sm ${button.cls}"
           ${button.attr}="${esc(item.artifact.id)}"${next.taskId ? ` data-task="${esc(next.taskId)}"` : ""}>
           ${icon(button.icon)}<span>${esc(next.label)}</span>
         </button>`
      : "";

  return `
    <div class="upload-next ${control ? "" : "is-inert"}">
      <p class="upload-next-text">${esc(next.explanation)}</p>
      ${control}
    </div>`;
}

/* Какой контроль соответствует шагу. `reanalyze` уже живёт в блоке ошибки
   анализа, поэтому здесь его нет — иначе на карточке было бы две одинаковые
   кнопки «Повторить анализ». */
const ACTION_BUTTON = {
  enqueue: { attr: "data-enqueue", cls: "btn-primary", icon: "queue" },
  // «Выбрать пластину» не получает собственной кнопки: сам выбор делается на
  // плитках пластин ниже, а дублирующая кнопка вела бы туда же. Остаётся текст
  // шага — он объясняет, что и зачем выбирать.
  confirm_review: { attr: "data-confirm-review", cls: "btn-primary", icon: "check" },
  confirm_scale: { attr: "data-confirm-scale", cls: "btn-primary", icon: "ruler" },
  slice: { attr: "data-goto-slicing", cls: "", icon: "play" }
};

/* ── Единицы модели ─────────────────────────────────────────────

   STL не хранит единиц измерения — его габариты это просто числа. Пока никто
   не сказал, что они значат, размеры недоказуемы: модель может оказаться в
   25.4 раза меньше, а проверка «влезает ли в стол» этого не заметит. Сервер
   уже умеет принимать такое утверждение (POST /artifacts/:id/scale) и уже
   отказывает в ночном запуске без него — не хватало только места, где его
   можно сделать.

   Показываем ПОСЛЕ подтверждения тоже: кто и когда сказал — часть того же
   факта, и без этого «подтверждено» неотличимо от «никто не спрашивал». */
function scaleHtml(item) {
  const scale = item.status?.scale;
  if (!scale) return "";
  if (scale.confirmedBy && !scale.stale) {
    return `<p class="upload-note upload-note-ok">${icon("check")}<span>Единицы подтверждены: ${esc(
      SCALE_LABEL[scale.units] || scale.units
    )}${scale.scaleFactor && scale.scaleFactor !== 1 ? ` × ${scale.scaleFactor}` : ""} — ${esc(
      scale.confirmedBy
    )}${scale.confirmedAt ? `, ${esc(scale.confirmedAt.slice(0, 16).replace("T", " "))}` : ""}</span></p>`;
  }
  if (scale.stale && scale.confirmedBy) {
    return `<p class="upload-note upload-note-warn">${icon(
      "warn"
    )}<span>Подтверждение единиц устарело: файл изменился. Подтвердите заново.</span></p>`;
  }
  return "";
}

const SCALE_LABEL = { mm: "миллиметры", cm: "сантиметры", inch: "дюймы", m: "метры" };

/* Сводка над списком: сколько файлов и в каком они состоянии. С десятками
   загрузок «сколько всего» и «сколько с ошибкой» — первое, что нужно знать,
   и единственное, что нельзя прочитать, не пролистав список целиком. */
export function listSummary(items) {
  const s = { total: items.length, working: 0, ready: 0, attention: 0 };
  for (const it of items) {
    if (it.stage === "error" || it.stage === "failed") s.attention++;
    else if (it.stage === "queued" || it.stage === "uploading" || it.stage === "analyzing") s.working++;
    else if (it.analysis && (it.analysis.verdict === "blocked" || it.analysis.verdict === "review")) s.attention++;
    else s.ready++;
  }
  return s;
}

export function listBarHtml(items) {
  const s = listSummary(items);
  const parts = [chip(`всего: ${s.total}`, "mute")];
  if (s.working) parts.push(chip(`в работе: ${s.working}`, "info", true));
  if (s.ready) parts.push(chip(`принято: ${s.ready}`, "ok"));
  if (s.attention) parts.push(chip(`требуют внимания: ${s.attention}`, "warn"));
  return parts.join("");
}

/* Находка = факт + (необязательно) что с этим делать. Подсказка идёт отдельной
   строкой: сообщение остаётся описанием причины, а не инструкцией. */
/* Знак находки — SVG из общего набора, а не символ юникода: ⚠/⛔ покрыты
   далеко не всеми шрифтами и на части систем рисовались пустым квадратом
   либо чужим цветным эмодзи. */
function findingHtml(f, cls, glyph) {
  const hint = f.hint ? `<span class="upload-hint">${esc(f.hint)}</span>` : "";
  return `<li class="${cls}">${icon(glyph)}<span>${esc(f.message)}${hint}</span></li>`;
}

/* Вердикт «заблокировано» сам по себе ничего не объясняет, а рядом ещё и висит
   черновик в NEEDS_REVIEW — со стороны это два непонятных статуса об одном и том
   же. Поэтому даём одну человеческую фразу: что произошло и что дальше. */
const VERDICT_NOTE = {
  blocked: "Файл не удалось подготовить к печати — причина ниже. Задание отложено на проверку.",
  review: "Файл сохранён, но автоматически распознать его не вышло — нужен взгляд оператора.",
  needs_input: "Файл принят, но для планирования не хватает данных.",
  needs_preparation: "Файл принят. Это модель — перед печатью её нужно нарезать (раздел «Слайсинг»)."
};

function verdictNote(a) {
  const note = VERDICT_NOTE[a.verdict];
  return note ? `<p class="upload-note">${esc(note)}</p>` : "";
}

/* Подтверждение проверки: кто прочитал чужие параметры и взял их на себя.
   Отдельная строка, а не пометка внутри «Технических подробностей»: это факт об
   ответственности, и он должен быть виден там же, где принимается решение. */
export function reviewHtml(item) {
  const review = item.status?.review;
  if (!review) return "";
  if (review.confirmedBy && !review.stale) {
    return `<p class="upload-note upload-note-ok">${icon("check")}<span>Проверку подтвердил ${esc(
      review.confirmedBy
    )}${review.confirmedAt ? `, ${esc(review.confirmedAt.slice(0, 16).replace("T", " "))}` : ""}${
      review.note ? ` — ${esc(review.note)}` : ""
    }</span></p>`;
  }
  if (review.stale && review.staleReason) {
    return `<p class="upload-note upload-note-warn">${icon("warn")}<span>Подтверждение устарело: ${esc(
      review.staleReason
    )}</span></p>`;
  }
  return "";
}

function taskHtml(item) {
  if (!item.task) return "";
  const reason = item.task.reason
    ? `<div class="upload-task-reason">${esc(item.task.reason)}</div>`
    : "";
  return `
    <div class="upload-task">Черновик задания:
      <b>${esc(item.task.title)}</b>
      <span class="upload-chip chip-info"><i class="dot"></i>${esc(TASK_STATE[item.task.state] || item.task.state)}</span>
      <code>${esc(item.task.id)}</code>
    </div>${reason}`;
}

/* NEEDS_REVIEW/DRAFT — внутренние имена состояний; оператору нужны слова. */
const TASK_STATE = {
  DRAFT: "черновик",
  NEEDS_REVIEW: "нужна проверка",
  QUEUED: "в очереди",
  PLANNED: "запланировано",
  ASSIGNED: "назначено принтеру",
  DISPATCHING: "отправляется",
  PRINTING: "печатается",
  COMPLETED: "напечатано",
  CANCELLED: "отменено",
  FAILED: "сбой"
};

function metaRows(a, item) {
  const d = a.data || {};
  const parts = [];
  const add = (k, v) => {
    if (v !== null && v !== undefined && v !== "") parts.push(`<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`);
  };

  add("Формат", fmtFormatLabel(a.detectedFormat));
  if (a.detectedFormat === "stl") {
    add("Тип STL", d.stlVariant === "ascii" ? "ASCII" : "бинарный");
    add("Треугольников", d.triangles);
    add("Единицы", "неизвестны (STL их не хранит)");
    add("Габариты", fmtGeometry(d));
  } else if (a.detectedFormat === "gcode") {
    add("Слайсер", joinVer(d.slicer, d.slicerVersion));
    add("Принтер", d.printerModel);
    add("Материал", a.material);
    add("Время печати", fmtDuration(a.estimatedDurationS));
    add("Филамент", a.estimatedFilamentG != null ? `${a.estimatedFilamentG} г` : null);
    add("Высота слоя", a.layerHeightMm != null ? `${a.layerHeightMm} мм` : null);
    add("Сопло", a.nozzleDiameterMm != null ? `${a.nozzleDiameterMm} мм` : null);
    add("Температуры", fmtTemps(d.nozzleTempC, d.bedTempC));
    add("Габариты", fmtBbox(d.bbox, true));
  } else if (a.detectedFormat === "3mf") {
    add("Класс", fmt3mfClass(d.threeMfClass));
    add("Создан в", fmtProducer(d));
    add("Единицы", fmtUnits(d));
    add("Объектов", d.objectCount);
    add("Build items", d.buildItemCount);
    // >1 — модель разложена по нескольким частям (production extension 3MF).
    if (d.modelPartCount > 1) add("Частей модели", d.modelPartCount);
    add("Пластин", d.plateCount);
    add("Выбрана пластина", plateChoiceLabel(item, d));
    add("Материал", a.material);
    add("G-code внутри", fmtGcodePayload(d));
    // Нарезанный пакет: что сервер вычитал из самого G-code, который поедет на
    // принтер, — а не только из описания пакета.
    if (d.threeMfClass === "sliced") {
      add("Принтер", d.printerModel);
      add("Время печати", fmtDuration(a.estimatedDurationS));
      add("Филамент", a.estimatedFilamentG != null ? `${a.estimatedFilamentG} г` : null);
      add("Высота слоя", a.layerHeightMm != null ? `${a.layerHeightMm} мм` : null);
      add("Сопло", a.nozzleDiameterMm != null ? `${a.nozzleDiameterMm} мм` : null);
    }
    add("Габариты", fmtGeometry(d));
    add("По пластинам", fmtPlates(d.geometry));
  }
  return parts.join("");
}

/* ── Форматирование, специфичное для загрузок ───────────────── */

function fmtFormatLabel(f) {
  if (f === "gcode") return "G-code";
  if (f === "3mf") return "3MF";
  if (f === "stl") return "STL";
  return "неизв.";
}

function fmt3mfClass(c) {
  return (
    {
      generic: "модель 3MF",
      slicer_project: "проект слайсера",
      sliced: "нарезанный / G-code 3MF",
      // «unknown» больше не значит «мы не смогли открыть файл» — только «внутри
      // архива нет 3D-модели». Причина всегда приходит отдельной находкой.
      unknown: "архив без 3D-модели"
    }[c] || c
  );
}

const PRODUCER = {
  orcaslicer: "OrcaSlicer",
  bambustudio: "Bambu Studio",
  prusaslicer: "PrusaSlicer",
  cura: "Cura",
  other: "другой слайсер"
};

/* «Создан в» — название слайсера, а в скобках его собственная подпись из файла
   (`OrcaSlicer-2.1.1`), чтобы видеть версию. Если файл ничего не сообщает —
   строка не выводится вовсе, а не показывает «—». */
function fmtProducer(d) {
  const label = d.producer ? PRODUCER[d.producer] || d.producer : null;
  if (!label) return d.slicer || null;
  return d.slicer && d.slicer !== label ? `${label} (${d.slicer})` : label;
}

function fmtGcodePayload(d) {
  if (!d.hasGcodePayload) return "нет — это модель, её ещё нужно нарезать";
  const n = Array.isArray(d.gcodeEntries) ? d.gcodeEntries.length : 0;
  if (n > 1) return `да, ${n} шт.`;
  const p = d.payload;
  if (!p || !p.entry) return "да";
  const sum =
    p.md5Verified === true ? " · контрольная сумма сходится" : p.md5Verified === false ? " · контрольная сумма НЕ сходится" : "";
  return `да — ${p.entry}${sum}`;
}

export function guessFormat(name) {
  const ext = (name.split(".").pop() || "").toLowerCase();
  if (ext === "gcode" || ext === "gco" || ext === "g") return "gcode";
  if (ext === "3mf") return "3mf";
  if (ext === "stl") return "stl";
  return "unknown";
}

function fmtBbox(bbox, unitsKnown) {
  if (!bbox || !bbox.size) return null;
  const conf = bbox.confidence && bbox.confidence !== "high" ? ` · точность: ${bbox.confidence}` : "";
  return `${fmtTriple(bbox.size, unitsKnown)}${conf}`;
}

/* Габариты из нормализованного `geometry` (анализатор ≥ 1.1.0): миллиметры
   показываются только тогда, когда файл действительно доказал единицы —
   иначе выводятся исходные числа с явной пометкой. Старые записи анализа
   (без `geometry`) читаются по прежней схеме bbox + units. */
function fmtGeometry(d) {
  const g = d.geometry;
  if (!g) return fmtBbox(d.bbox, d.units && d.units !== "unknown");
  if (g.sizeMm) return fmtTriple(g.sizeMm, true);
  if (g.multiPlate) {
    return g.sceneSizeMm
      ? `${fmtTriple(g.sceneSizeMm, true)} — суммарно по ${g.plateCount} пластинам, не размер одной печати`
      : `не определены: ${g.plateCount} пластин, выберите одну`;
  }
  if (g.sizeRaw) return fmtTriple(g.sizeRaw, false);
  return null;
}

/* «Выбрана пластина» — состояние с сервера, а не вывод браузера. Пустая строка
   там, где выбора нет: свойство «не выбрана» уже сказано следующим шагом. */
function plateChoiceLabel(item, d) {
  const state = item.status?.plates;
  if (!state || !(d.plateCount > 1)) return null;
  if (state.selectedIndex === null || state.selectedIndex === undefined) return null;
  return `№${state.selectedIndex}${state.confirmedBy ? ` (${state.confirmedBy})` : ""}`;
}

function fmtPlates(g) {
  if (!g || !Array.isArray(g.plates) || g.plates.length < 2) return null;
  return g.plates
    .map((p) => {
      const size = p.sizeMm ? fmtTriple(p.sizeMm, true) : p.sizeRaw ? fmtTriple(p.sizeRaw, false) : "—";
      return `#${p.index}: ${size} (объектов: ${p.objectCount})`;
    })
    .join(" · ");
}

function fmtUnits(d) {
  const g = d.geometry;
  const units = (g && g.sourceUnits) || d.units;
  if (!units) return null;
  if (units === "unknown") {
    const declared = g && g.declaredUnits;
    return declared ? `не распознаны («${declared}»)` : "не указаны";
  }
  return units;
}

function fmtTriple(size, unitsKnown) {
  const [x, y, z] = size.map((v) => Math.round(v * 100) / 100);
  return `${x} × ${y} × ${z}${unitsKnown ? " мм" : " (ед. неизв.)"}`;
}

function fmtTemps(nozzle, bed) {
  const parts = [];
  if (nozzle != null) parts.push(`сопло ${nozzle}°`);
  if (bed != null) parts.push(`стол ${bed}°`);
  return parts.length ? parts.join(" · ") : null;
}

function joinVer(name, ver) {
  if (!name) return null;
  return ver ? `${name} ${ver}` : name;
}
