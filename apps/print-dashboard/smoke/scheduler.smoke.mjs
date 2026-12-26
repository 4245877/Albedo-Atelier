import assert from "node:assert/strict";
import test from "node:test";
import { CDP_URL, closeTab, connect, openTab, probeCdp } from "./cdp.mjs";
import { MOCK_DASHBOARD, startMockServer } from "./mockServer.mjs";

const version = await probeCdp();
const scheduler = "/api/print/scheduler";
const reason = "К заданию не прикреплён файл";
const primaryProblem = { code: "NO_FILE", kind: "blocker", title: reason };

test("Зал, новая печать и планировщик показывают одну причину и сохраняют показанную версию",
  { skip: version ? false : `no CDP browser at ${CDP_URL}` }, async () => {
  const task = { id: "q1", title: "Cable.gcode", state: "QUEUED", priority: 1, version: 5,
    pinnedPrinterId: "monitor", targetPrinter: "monitor" };
  const row = { task, entry: { version: 2 }, fileInfo: { kind: "missing" } };
  const printers = ["monitor", "k2", "a1"].map((id) => ({ id, name: id, online: false, jobsSupported: id !== "monitor" }));
  const draft = { state: "DRAFT", id: "d", version: 7, revision: 2, createdAt: "2026-11-01T12:00:00Z" };
  const proposal = { plan: draft, assignments: [], frozen: [], staleness: { stale: false }, canConfirm: false };
  const writes = [];
  const mock = await startMockServer({
    api: {
      "/api/dashboard": { ...MOCK_DASHBOARD, queue: [{ ...MOCK_DASHBOARD.queue[0], title: task.title }] },
      "/api/print/launch": { rows: [{ taskId: task.id, state: "blocked", summary: reason, primaryProblem }] },
      "/api/print/launch/q1": { preview: { taskId: task.id, displayTitle: task.title, state: "blocked",
        candidates: [], primaryProblem, recommendedPrinterId: null } },
      "/api/print/tasks/q1": row,
      "/api/print/artifacts": { artifacts: [{ artifact: { id: "other", name: task.title, kind: "gcode" },
        analysis: { state: "ready", verdict: "schedulable" }, status: { executable: true } }] },
      "/api/print/slicing/runtime": { runtime: {}, coverage: printers.map((p) => ({ ...p, printerId: p.id })) },
      [scheduler + "/queue"]: { queue: [row] },
      [scheduler + "/compatibility"]: { printers, rows: [{ taskId: task.id, title: task.title,
        results: printers.map((p) => ({ printerId: p.id, verdict: "blocked", blockers: [{ code: "no_file", message: reason }] })) }] },
      [scheduler + "/plans"]: { plans: [draft, { id: "a", state: "ACTIVE", revision: 1, confirmedAt: "2026-08-14T12:00:00Z" }] },
      [scheduler + "/plans/a"]: { plan: { id: "a", state: "ACTIVE", revision: 1, confirmedAt: "2026-08-14T12:00:00Z" },
        assignments: [], frozen: [], staleness: { stale: false } },
      [scheduler + "/plans/d"]: proposal
    },
    async handle(req, key) {
      if (req.method !== "POST" || !key.startsWith(scheduler)) return null;
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw || "{}");
      writes.push({ key, body });
      if (key.endsWith("/params")) Object.assign(task, body, { version: task.version + 1 });
      if (key.endsWith("/recompute")) {
        proposal.canConfirm = true;
        proposal.frozen = [{ assignment: { id: "near", taskId: "other", planId: "a" } }];
      }
      if (key.endsWith("/confirm")) {
        proposal.canConfirm = false;
        proposal.staleness = { stale: true, reason: "изменилась очередь" };
        return { status: 409, body: { error: { message: "Изменилась очередь. Пересчитайте рекомендации." } } };
      }
      return { status: 200, body: { ok: true } };
    }
  });
  const tab = await openTab(mock.url);
  const cdp = await connect(tab.webSocketDebuggerUrl);
  const evaluate = async (expression) => {
    const reply = await cdp.send("Runtime.evaluate", { expression, returnByValue: true });
    assert.equal(reply.exceptionDetails, undefined, expression);
    return reply.result.value;
  };
  const wait = async (expression) => {
    for (let n = 0; n < 80; n++) {
      if (await evaluate(expression)) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail(`Timeout: ${expression} ${cdp.exceptions.join(", ")}`);
  };
  const click = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  try {
    await cdp.send("Runtime.enable");
    await wait(`document.querySelector('[data-act="task"][data-task="q1"]') && document.body.innerText.includes('${reason}')`);
    await click('[data-act="task"][data-task="q1"]');
    await wait(`document.querySelector('#modal-content').innerText.includes('отдельное задание')`);
    await click(".modal-x");
    await click('[data-act="launch"][data-task="q1"]');
    await wait(`document.querySelector('#modal-content').innerText.includes('${reason}')`);
    await click('#modal-content [data-goto="newprint"]');
    await wait(`document.querySelector('.modal-backdrop').hidden && !document.querySelector('#newprint').hidden && !!document.querySelector('[data-np-action="pick-file"]')`);
    await click('[data-np-action="pick-file"]');
    await wait(`document.querySelectorAll('[data-np-action="pick-printer"]').length === 2`);
    assert.equal(await evaluate(`!!document.querySelector('[data-np-action="pick-printer"][data-id="monitor"]')`), false);

    await click('[data-work-tab="scheduler"]');
    await wait(`document.querySelector('.mx-reason')?.innerText.includes('${reason}')`);
    const section = await evaluate("document.querySelector('#scheduler-body').innerText");
    assert.match(section, /Действующий план[\s\S]*Предложение планировщика/);
    assert.match(section, /Нет назначений и допустимых переносов/);
    assert.doesNotMatch(section, /Подтвердить план вручную|нарезан/);
    assert.equal(await evaluate(`document.querySelectorAll('.sch-tools button:disabled').length`), 2);
    assert.equal(await evaluate(`!!document.querySelector('.sch-matrix')`), false);
    for (const [index, pin] of ["", "k2", "k2"].entries()) {
      await wait(`!!document.querySelector('form[data-task-version="${5 + index}"]')`);
      await click('[data-sch-action="toggle-edit"]');
      assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('select[name=pin] option:enabled'), o => o.value)`), ["", "k2", "a1"]);
      if (index === 1) assert.equal(await evaluate("document.querySelector('select[name=pin]').value"), "");
      await evaluate(`document.querySelector('select[name=pin]').value = '${pin}'`);
      await evaluate(`document.querySelector('.sch-edit input[name=priority]').value = '${index + 2}'`);
      await click('form[data-sch-form="params"] button[type=submit]');
    }
    await wait(`!!document.querySelector('form[data-task-version="8"]')`);
    assert.deepEqual(writes.map((w) => [w.key, w.body.expectedVersion, w.body.pinnedPrinterId, w.body.priority]), [
      [scheduler + "/tasks/q1/params", 5, null, 2],
      [scheduler + "/tasks/q1/params", 6, "k2", 3],
      [scheduler + "/tasks/q1/params", 7, undefined, 4]
    ]);
    await click('[data-sch-action="recompute-all"]');
    await wait(`!!document.querySelector('[data-sch-action="confirm"]')`);
    await click('[data-sch-action="confirm"]');
    await wait(`document.querySelector('.sch-stale-plan')?.innerText.includes('изменилась очередь')`);
    assert.deepEqual(writes.at(-1), { key: scheduler + "/plans/d/confirm", body: { expectedVersion: 7 } });
    assert.equal(await evaluate(`!!document.querySelector('[data-sch-action="confirm"]')`), false);
    await click('.sch-row [data-goto="newprint"]');
    await wait(`!document.querySelector("#newprint").hidden && !!document.querySelector('[data-np-action="pick-file"]')`);
    assert.equal(await evaluate(`JSON.parse(sessionStorage.getItem("albedo-newprint")).artifactId`), null);
    assert.ok(!mock.requests.some((r) => r.method === "POST" && /launch|start|\/pin$|\/unpin$/.test(r.path)));
    assert.deepEqual(cdp.exceptions, []);
  } finally {
    cdp.close();
    await closeTab(tab.id);
    await mock.close();
  }
});

for (const [width, height] of [[1440, 900], [390, 844]]) {
test(`планировщик ${width}×${height} сохраняет раскрытия, позицию и редактор при штатном опросе`,
  { skip: version ? false : `no CDP browser at ${CDP_URL}` }, async () => {
  const task = { id: "row1", title: "Зажим", state: "QUEUED", version: 4, priority: 1, pinnedPrinterId: "k2" };
  const other = { ...task, id: "row2", title: "Корпус", pinnedPrinterId: null };
  const queue = [task, other].map((t, i) => ({ task: t, entry: { version: 1, position: (i + 1) * 10 },
    fileInfo: { kind: "executable" } }));
  const printers = [
    { id: "k2", name: "Creality K2", online: true, jobsSupported: true, protocol: "moonraker",
      buildVolume: { x: 274, y: 299.5, z: 280 }, buildVolumeSource: "printer" },
    { id: "x", name: "Kobra X", online: false, jobsSupported: false,
      lastCycle: { state: "RUNNING", updatedAt: "2026-11-01T10:00:00Z" } }
  ];
  const blocker = { code: "material_mismatch", message: "Требуется PLA" };
  const rows = queue.map(({ task: t }) => ({ taskId: t.id, title: t.title, results: [
    { printerId: "k2", verdict: "blocked", blockers: [blocker], reviews: [{ message: "Проверить размер" }],
      profileVolume: { x: 260, y: 260, z: 260 } },
    { printerId: "x", verdict: "blocked", blockers: [{ code: "monitoring_only", message: "Только наблюдение" }] }
  ] }));
  const operations = Array.from({ length: 85 }, (_, i) => ({ id: "request-" + i, printerId: "x",
    label: "Снять модель", type: "PART_REMOVAL", state: "PENDING", blocking: i > 0,
    cycle: i === 84 ? "current" : "previous", bedCycleId: "cycle-" + i, createdAt: "2026-11-01T10:00:00Z" }));
  const mock = await startMockServer({ api: {
    [scheduler + "/queue"]: { queue },
    [scheduler + "/compatibility"]: { printers, rows, operations },
    [scheduler + "/night"]: { window: "21:30 – 07:30", candidates: [],
      rejected: printers.map((p) => ({ taskId: task.id, title: task.title, printerId: p.id, reasons: ["Нет разрешения"] })) }
  } });
  const tab = await openTab("about:blank");
  const cdp = await connect(tab.webSocketDebuggerUrl);
  const read = async (expression) => {
    const reply = await cdp.send("Runtime.evaluate", { expression, returnByValue: true });
    assert.equal(reply.exceptionDetails, undefined, expression);
    return reply.result.value;
  };
  const wait = async (condition) => {
    const deadline = Date.now() + 24000;
    while (Date.now() < deadline) {
      if (await read(condition)) return;
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    assert.fail(`Timeout: ${condition} ${cdp.exceptions.join(", ")}`);
  };
  try {
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: 'localStorage.setItem("albedo-mode","works");localStorage.setItem("albedo-work","scheduler");'
    });
    await cdp.send("Page.navigate", { url: mock.url });
    await wait(`document.querySelectorAll(".sch-row").length === 2`);
    const polls = `performance.getEntriesByType('resource').filter(r => r.name.endsWith('/scheduler/compatibility')).length`;
    await read(`(() => {
      const root = document.querySelector("#scheduler-body");
      window.initialRow = root.querySelector(".sch-row");
      for (const sel of ['[data-sch-action="compare"]', '[data-sch-action="toggle-edit"]',
        '[data-fold="matrix"] > summary', '.mx-cell', '[data-fold="night"] > summary',
        '[data-fold="night-row1"] > summary', '[data-fold="add"] > summary', '[data-fold$="-previous"] > summary']) {
        root.querySelector(sel).click();
      }
      root.querySelector('input[name=title]').value = 'Черновик';
      const field = root.querySelector('input[name=priority]');
      field.value = "17";
      field.focus({preventScroll:true});
      window.scrollTo({top:340, behavior:"instant"});
    })()`);
    const inspect = () => read(`(() => {
      const root = document.querySelector("#scheduler-body");
      return {
        scroll: scrollY, focus: document.activeElement.name, value: document.activeElement.value,
        task: document.activeElement.closest('.sch-row')?.dataset.task,
        draft: root.querySelector('input[name=title]').value,
        open: Array.from(root.querySelectorAll("details[open]"), (d) => d.dataset.fold).sort(),
        aria: Array.from(root.querySelectorAll('[aria-expanded="true"]'), (b) => b.dataset.schAction),
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        history: root.querySelector('[data-fold$="-previous"] .sch-history').children.length,
        comparison: !root.querySelector('.sch-row[data-task="row1"] .sch-comparison').hidden,
        matrix: !root.querySelector('[data-detail="row1"]').hidden
      };
    })()`);
    const start = await inspect();
    assert.equal(start.focus, "priority");
    assert.equal(start.value, "17");
    assert.equal(start.scroll, 340);
    assert.equal(start.open.length, 5);
    assert.equal(start.history, 84);
    assert.equal(start.overflow, false);
    assert.ok(start.aria.includes("cell") && start.aria.includes("compare") && start.aria.includes("toggle-edit"));
    assert.ok(start.matrix && start.comparison);
    const cards = await read(`document.querySelector('.sch-comparison').innerText`);
    assert.match(cards, /position_max/);
    assert.match(cards, /260 × 260/);
    assert.match(cards, /Нет связи[\s\S]*Последняя запись о столе/);
    const next = await read(`initialRow.querySelector(".sch-next").innerText`);
    assert.match(next, /Требуется PLA[\s\S]*Проверить запуск/);
    const baseline = await read(polls);
    await wait(`${polls} > ${baseline}`);
    assert.deepEqual(await inspect(), start);
    assert.equal(await read("initialRow.isConnected"), true);
    blocker.message = "Требуется PETG";
    await wait(`document.querySelector('.sch-row[data-task="row1"] .sch-next')?.innerText.includes("Требуется PETG")`);
    assert.deepEqual(await inspect(), start);
    task.version++;
    queue.reverse();
    rows.reverse();
    await wait(`document.querySelector('.sch-row[data-task="row1"] .sch-next')?.innerText.includes("Требуется PETG") &&
      !!document.querySelector('.sch-row[data-task="row1"] .sch-stale')`);
    assert.deepEqual(await inspect(), start);
    assert.equal(await read(`document.querySelector('.sch-row[data-task="row1"] form').dataset.taskVersion`), "4");
    // The dashboard itself renews its monitoring lease even on an untouched tab.
    assert.deepEqual(mock.requests.filter((r) => r.path.startsWith("/api/print/operations") ||
      (r.method !== "GET" && r.path !== "/api/monitoring/lease")), []);
    queue.length = 0;
    rows.length = 0;
    await read(`document.dispatchEvent(new CustomEvent("work-section-open", {detail:{id:"scheduler"}}))`);
    await wait(`document.querySelector('#scheduler-body').innerText.includes("Очередь пуста")`);
    assert.ok(await read(`!!document.querySelector('#scheduler-body [data-goto="newprint"]')`));
    assert.deepEqual(cdp.exceptions, []);
  } finally {
    cdp.close();
    await closeTab(tab.id);
    await mock.close();
  }
});
}
