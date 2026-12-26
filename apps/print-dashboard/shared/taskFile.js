export const TASK_STATE = {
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

/** Same recovery action in the queue, matrix, task and launch dialogs. */
export function missingFileHtml({ showReason = true } = {}) {
  return `<div class="slice-warn">
    ${showReason ? "<strong>К заданию не прикреплён файл.</strong> " : ""}
    Загрузка создаст отдельное задание. Эта запись останется в очереди.
    <button type="button" class="btn btn-sm" data-goto="newprint" data-modal-close>Новая печать</button>
  </div>`;
}
