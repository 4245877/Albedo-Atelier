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
    assert.ok(!mock.requests.some((r) => r.method === "POST" && /launch|start|\/pin$|\/unpin$/.test(r.path)));
    assert.deepEqual(cdp.exceptions, []);
  } finally {
    cdp.close();
    await closeTab(tab.id);
    await mock.close();
  }
});
