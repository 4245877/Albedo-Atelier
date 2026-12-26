import assert from "node:assert/strict";
import test from "node:test";
import { CDP_URL, closeTab, connect, openTab, probeCdp } from "./cdp.mjs";
import { startMockServer } from "./mockServer.mjs";

const version = await probeCdp();
const next = (kind, id) => ({ kind, taskId: "t_" + id, actionable: true, label: kind, explanation: "Шаг " + kind });
const model = (id, name = "Держатель.stl") => ({
  artifact: { id, name, kind: "model" },
  task: { id: "t_" + id, title: name, state: "DRAFT" },
  analysis: { detectedFormat: "stl", state: "ready", verdict: "needs_preparation", warnings: [], blockers: [] },
  status: { executable: false, next: next("slice", id) }
});

test("Загрузка по ID → Слайсинг, пластины, повтор нарезки, готовые файлы и исчезновение модели",
  { skip: version ? false : `no CDP browser at ${CDP_URL}` }, async () => {
  const project = model("project", "Пластины.3mf");
  project.analysis.detectedFormat = "3mf";
  project.analysis.data = {
    projectSettings: { printer: "A1" }, plateCount: 2,
    plates: [1, 2].map((index) => ({ index, source: "model_settings", objects: [{ objectId: "1" }] }))
  };
  project.status = { next: next("select_plate", "project"), plates: { count: 2, required: true } };
  const ready = ["gcode", "3mf"].map((format) => ({
    artifact: { id: format, name: "Ready." + format, kind: format === "3mf" ? "model" : "gcode" },
    task: { id: "t_" + format, state: "DRAFT" },
    analysis: { detectedFormat: format, state: "ready", verdict: format === "3mf" ? "review" : "schedulable" },
    status: { executable: true, next: next("enqueue", format) }
  }));
  const artifacts = [model("first"), model("second"), project, ...ready];
  const coverage = ["k2", "a1", "observer"].map((id) => ({
    printerId: id, printerName: id, jobsSupported: id !== "observer", online: false
  }));
  const sets = ["k2", "k2", "a1"].map((printerId, i) => ({
    id: "set" + i, printerId, name: printerId + " · " + i, approved: true, validation: "valid"
  }));
  const profiles = [
    { id: "a1-old", type: "machine", name: "A1", createdAt: "2026-07-17", source: "first" },
    { id: "a1-new", type: "machine", name: "A1", createdAt: "2026-09-05", source: "second" },
    { id: "k2-machine", type: "machine", name: "K2" },
    { id: "p", type: "process", name: "PLA" },
    { id: "f", type: "filament", name: "PETG" }
  ].map((p) => ({ ...p, status: "active" }));
  const variants = [];
  const tasks = [];
  const posts = [];
  const delayed = Promise.withResolvers();
  const received = Promise.withResolvers();
  const mock = await startMockServer({
    api: {
      "/api/print/artifacts": { artifacts },
      "/api/print/slicing/runtime": { coverage, runtime: { available: true } },
      "/api/print/slicing/profiles": { profiles },
      "/api/print/slicing/profile-sets": { sets },
      "/api/print/slicing/variants": { variants },
      "/api/print/tasks": { tasks },
      "/api/print/assignments": { assignments: [] }
    },
    async handle(req, key) {
      if (key === "/api/print/slicing/profile-sets/preview") {
        const query = new URL(req.url, "http://localhost").searchParams;
        if (query.get("machine") === "a1-new") {
          received.resolve();
          await delayed.promise;
        }
        const unavailable = query.get("printer") === "k2"
          ? { "a1-old": "Нужен принтер A1", "a1-new": "Нужен принтер A1" }
          : { "k2-machine": "Нужен принтер K2" };
        return { status: 200, body: { unavailable, canCreate: ["machine", "process", "filament"].every((k) => query.has(k)) } };
      }
      if (req.method !== "POST" || !key.startsWith("/api/print/")) return null;
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const data = JSON.parse(raw || "{}");
      posts.push({ key, data });
      if (key === "/api/print/artifacts/project/plate") {
        project.status = { next: next("slice", "project"), plates: { count: 2, selectedIndex: data.plateIndex } };
      } else if (key === "/api/print/slicing/slice") {
        variants.push({ id: "v", taskId: "t_second", sourceArtifactId: data.artifactId, profileSetId: data.profileSetId,
          targetPrinterId: data.targetPrinterId, state: "failed", error: "Ошибка геометрии" });
        return { status: 200, body: { variant: variants[0] } };
      } else if (key === "/api/print/slicing/variants/v/rerun") {
        if (posts.filter((p) => p.key === key).length <= 2) {
          return { status: 409, body: { error: { message: "Временный отказ" } } };
        }
        Object.assign(variants[0], { state: "ready", error: null, outputArtifactId: "out", orcaEtaS: 600,
          filamentG: 23, warnings: [{ message: "Проверьте поддержки" }] });
        artifacts.push({ ...ready[0], artifact: { id: "out", kind: "gcode", name: "output.gcode" } });
        return { status: 200, body: { variant: variants[0] } };
      } else if (key.endsWith("/promote")) {
        tasks.push({ id: "t_second", state: "QUEUED", sliceVariantId: "v" });
        return { status: 200, body: { task: { task: tasks[0] } } };
      } else if (key.endsWith("/enqueue")) {
        const file = ready.find((it) => key.includes("/" + it.task.id + "/"));
        file.status.next.kind = "queued";
        file.task.state = "QUEUED";
        return { status: 200, body: { task: { task: file.task } } };
      } else if (key === "/api/print/slicing/profile-sets") {
        sets.push({ id: "created", printerId: data.printer, name: data.name, approved: false, validation: "valid" });
      } else if (key === "/api/print/slicing/profile-sets/created/approve") {
        sets.at(-1).approved = true;
      }
      return { status: 200, body: {} };
    }
  });
  const tab = await openTab("about:blank");
  const cdp = await connect(tab.webSocketDebuggerUrl);
  const evaluate = async (expression) => {
    const r = await cdp.send("Runtime.evaluate", { expression, returnByValue: true });
    assert.equal(r.exceptionDetails, undefined, expression);
    return r.result.value;
  };
  const wait = async (expression) => {
    for (let i = 0; i < 120; i++) {
      if (await evaluate(expression)) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const section = await evaluate("document.querySelector('[data-work]:not([hidden])')?.innerText.slice(0, 500)");
    assert.fail(`Timeout: ${expression} · ${section} · ${cdp.exceptions.join(", ")}`);
  };
  const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
  const click = async (selector) => {
    await wait(`${q(selector)} && !${q(selector)}.disabled`);
    await evaluate(q(selector) + ".click()");
  };
  const form = '[data-slice-form="slice"]';
  const editor = '[data-slice-form="create-set"]';
  const field = (name, scope = form) => q(scope + " [name=" + name + "]");
  const choose = async (name, id, scope = form) => {
    const selector = field(name, scope);
    await wait(`${selector} && !${selector}.disabled`);
    await evaluate(`(() => {const s = ${selector}; s.value = '${id}';
      s.dispatchEvent(new Event("change", {bubbles: true})); })()`);
  };
  const current = '[data-region="newSlice"]';
  const text = (str) => `${q(current)}?.innerText.includes('${str}')`;
  const reload = () => click(form + " [data-slice-action=reload]");
  try {
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source:
      'localStorage.setItem("albedo-mode","works");localStorage.setItem("albedo-work","uploads");' });
    await cdp.send("Page.navigate", { url: mock.url });
    await wait(`${q('[data-upload="second"] .upload-name')}?.innerText.includes("Держатель.stl · second")`);
    await click('[data-goto-slicing="second"]');
    await wait(`${field("artifactId")}?.value === "second"`);
    assert.equal(await evaluate(field("artifactId") + ".selectedOptions[0].text"), "Держатель.stl · second");
    assert.equal(await evaluate('document.querySelector("#newprint-body").childElementCount'), 0);
    assert.equal(await evaluate(`${field("printerId")}.options.length`), 3);
    await choose("printerId", "a1");
    assert.equal(await evaluate(field("profileSetId") + ".value"), "set2");
    await choose("printerId", "k2");
    await choose("profileSetId", "set1");
    sets.reverse();
    await reload();
    await wait(`${field("profileSetId")}.options[1].value === "set1"`);
    assert.equal(await evaluate(field("profileSetId") + ".value"), "set1");
    await click(form + " button[type=submit]");
    await wait(text("Ошибка геометрии"));
    assert.deepEqual(posts[0].data, { artifactId: "second", targetPrinterId: "k2", profileSetId: "set1" });
    await click(".slice-current [data-slice-action=rerun]");
    await wait(text("Временный отказ"));
    // An identical error on the second try keeps the same DOM and button.
    await click(".slice-current [data-slice-action=rerun]");
    await click(".slice-current [data-slice-action=rerun]");
    await wait(text("Проверьте поддержки"));
    assert.ok(await evaluate(text("23 г") + " && " + text("10 м")));
    await click(".slice-current [data-slice-action=promote]");
    await wait(text("Открыть проверку запуска"));
    await choose("artifactId", "project");
    await wait(text("select_plate"));
    assert.ok(await evaluate(text("Настройки проекта 3MF не применяются")));
    await click(form + ' [data-goto=uploads]');
    await wait('document.activeElement.dataset.upload === "project"');
    await click('[data-plate-view="project"][data-plate-index="2"]');
    await click('[data-select-plate="project"][data-plate-index="2"]');
    await click('[data-goto-slicing="project"]');
    await wait(text("пластина №2"));
    assert.equal(await evaluate(field("profileSetId") + ".value"), "set1");
    for (const file of ready) {
      await choose("artifactId", file.artifact.id);
      assert.equal(await evaluate(q(form + " button[type=submit]")), null);
      await click(form + " [data-slice-action=enqueue]");
      await wait(text("Открыть проверку запуска"));
      assert.equal(posts.at(-1).key, "/api/print/tasks/" + file.task.id + "/enqueue");
    }
    await choose("artifactId", "second");
    await click("#slice-editor > summary");
    const machine = field("machine", editor);
    await wait(`${machine} && !${machine}.disabled`);
    assert.equal(await evaluate(field("printer", editor) + ".value"), "k2");
    assert.equal(await evaluate(machine + ".value"), "");
    assert.ok(await evaluate(machine + ".options[1].disabled"));
    assert.match(await evaluate(machine + ".options[1].text"), /17\.07\.2026.*first.*Нужен принтер A1/);
    assert.match(await evaluate(machine + ".options[2].text"), /05\.09\.2026.*second/);
    assert.equal(await evaluate(q(editor + " [name=targetType]")), null);
    // Observe the old response being parsed, so the assertions run after it arrived.
    await evaluate(`(() => {
      const json = Response.prototype.json;
      Response.prototype.json = async function () {
        const body = await json.call(this);
        if (this.url.includes("machine=a1-new")) window.oldPreview = true;
        return body;
      };
    })()`);
    await choose("printer", "a1", editor);
    await choose("machine", "a1-new", editor);
    await received.promise;
    await choose("printer", "k2", editor);
    await wait(`!${machine}.disabled`);
    assert.equal(await evaluate(machine + ".value"), "");
    delayed.resolve();
    await wait("window.oldPreview");
    assert.equal(await evaluate(field("printer", editor) + ".value"), "k2");
    assert.ok(await evaluate(machine + ".options[1].disabled && !" + machine + ".options[3].disabled"));
    await choose("machine", "k2-machine", editor);
    await choose("process", "p", editor);
    await choose("filament", "f", editor);
    await wait(`!${q(editor + " button[type=submit]")}.disabled`);
    await evaluate(`${field("name", editor)}.value = "Проба K2"; ${field("name", editor)}.dispatchEvent(new Event("input", {bubbles:true}))`);
    await click(editor + " button[type=submit]");
    const approve = '[data-slice-action=approve][data-id=created]';
    await wait(q(approve));
    assert.deepEqual(posts.at(-1).data, { name: "Проба K2", printer: "k2", machine: "k2-machine", process: "p", filament: "f" });
    assert.equal(await evaluate(q(form + " [value=created]")), null);
    await click(approve);
    await wait(q(form + " [value=created]"));
    assert.equal(await evaluate(field("profileSetId") + ".value"), "set1");
    artifacts.splice(1, 1);
    await reload();
    await wait(text("больше нет в библиотеке"));
    assert.equal(await evaluate(field("artifactId") + ".value"), "");
    assert.equal(await evaluate(q(form + " button[type=submit]")), null);
    artifacts.length = 0;
    await reload();
    await wait("!" + field("artifactId"));
    assert.ok(await evaluate(text("Загрузить файл")));
    assert.deepEqual(posts.map((p) => p.key.split("/").at(-1)),
      ["slice", "rerun", "rerun", "rerun", "promote", "plate", "enqueue", "enqueue", "profile-sets", "approve"]);
    assert.deepEqual(cdp.exceptions, []);
  } finally {
    delayed.resolve();
    cdp.close();
    await closeTab(tab.id);
    await mock.close();
  }
});
