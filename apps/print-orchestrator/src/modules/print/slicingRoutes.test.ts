import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import Fastify, { type FastifyError, type FastifyInstance } from "fastify";

/*
 * The `/api/print/slicing` HTTP surface end-to-end through the real farmStore
 * singleton and the REAL vendored catalog, with no OrcaSlicer runtime configured
 * (ORCA_SLICER_CMD unset) — so it also proves the honest "runtime unavailable"
 * reporting and the approval blocker guard over HTTP. env freezes on first import,
 * so process.env is set here before anything that reads it is imported.
 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "slicing-routes-"));
const TOKEN = "slicing-test-token";
process.env.ORCHESTRATOR_API_TOKEN = TOKEN;
process.env.STATE_FILE_PATH = path.join(TMP, "state.json");
process.env.PRINTERS_CONFIG_PATH = path.join(TMP, "no-printers.json");
// Leave ORCA_SLICER_CMD unset → no runtime.

let app: FastifyInstance;

before(async () => {
  const { AppError } = await import("../../core/errors");
  const { registerSecurity } = await import("../../http/security");
  const { registerPrintQueueRoutes } = await import("./routes");
  const { farmStore } = await import("../../app/farmStore");

  app = Fastify();
  registerSecurity(app);
  app.setErrorHandler((error: FastifyError, _request, reply) => {
    if (error instanceof AppError) {
      reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
      return;
    }
    const status = typeof error.statusCode === "number" ? error.statusCode : 500;
    reply.code(status).send({ error: { code: "ERR", message: error.message } });
  });
  await app.register(registerPrintQueueRoutes, {
    prefix: "/api/print",
    services: farmStore,
    commands: farmStore.commands
  });
  await app.ready();

  // Deterministically import the catalog (no farmStore.start in this test).
  const imp = await app.inject({
    method: "POST",
    url: "/api/print/slicing/presets/import",
    headers: { authorization: `Bearer ${TOKEN}` }
  });
  assert.equal(imp.statusCode, 200);
});

after(async () => {
  await app.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

/*
 * The catalog these numbers describe is the one versioned in
 * config/slicers/orca since 5243262 (2026-09-05): the operator's explicit
 * selection from their Orca Cloud folder (user-dir-selection.json, 15 presets)
 * plus two machine corrections (corrections/selection.json) — 17 presets, every
 * one resolving through vendor/. The August catalog these tests were written
 * for had 21 revisions, one of them quarantined (a K2 export declaring a 0.4 mm
 * nozzle on a 0.2 printer_variant); the re-curation corrected that preset, and
 * these four tests kept failing on every checkout since — not an environment
 * difference, a stale expectation. Kept in step with presetImportService.test.ts,
 * which pins the same catalog by name.
 */
const CATALOG_PRESETS = 17;

test("POST /slicing/presets/import imports the real catalog (17 active, none quarantined)", async () => {
  const res = await app.inject({
    method: "POST",
    url: "/api/print/slicing/presets/import",
    headers: { authorization: `Bearer ${TOKEN}` }
  });
  assert.equal(res.statusCode, 200);
  const { result } = res.json();
  // The vendor/ closure resolves every Bambu A1 chain, the Creality K2 one and the
  // Ender-3 V3 KE one — everything the operator selected is usable.
  assert.equal(result.counts.active, CATALOG_PRESETS);
  assert.equal(result.counts.quarantined, 0);
  assert.equal(result.counts.invalid, 0);
  assert.equal(result.sourceIntegrity.ok, true);
  assert.deepEqual(result.missingParents, []);
});

test("GET /slicing/runtime honestly reports no runtime + the profile counts", async () => {
  const res = await app.inject({ method: "GET", url: "/api/print/slicing/runtime" });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.runtime.available, false);
  assert.ok(body.runtime.error, "expected an honest diagnostic");
  assert.equal(body.profileCounts.active, CATALOG_PRESETS);
  assert.equal(body.profileCounts.quarantined, 0);
  assert.ok(Array.isArray(body.coverage));
  assert.deepEqual(body.missingParents, []);
});

test("GET /slicing/profiles lists all 17 revisions; ?type filters", async () => {
  const all = await app.inject({ method: "GET", url: "/api/print/slicing/profiles" });
  assert.equal(all.json().profiles.length, CATALOG_PRESETS);
  const filament = await app.inject({ method: "GET", url: "/api/print/slicing/profiles?type=filament" });
  const profiles = filament.json().profiles as Array<{ name: string; type: string }>;
  assert.equal(profiles.length, 6);
  assert.ok(profiles.every((p) => p.type === "filament"), "the filter returns only filaments");
  assert.ok(profiles.some((p) => p.name === "PETG @K2"));
});

test("the Bambu A1 0.4 machine profile is served active, with its resolved BBL chain", async () => {
  const res = await app.inject({ method: "GET", url: "/api/print/slicing/profiles?type=machine" });
  const profiles = res.json().profiles as Array<{
    name: string;
    status: string;
    resolvedJson: string | null;
    metadata: { vendor?: string; inheritanceChain?: string[] };
  }>;
  const a1 = profiles.find((p) => p.name === "Bambu Lab A1 0.4 PETG");
  assert.ok(a1, "expected the Bambu Lab A1 0.4 PETG machine profile");
  assert.equal(a1.status, "active");
  assert.equal(a1.metadata.vendor, "BBL");
  assert.deepEqual(a1.metadata.inheritanceChain, [
    "fdm_machine_common",
    "fdm_bbl_3dp_001_common",
    "Bambu Lab A1 0.4 nozzle",
    "Bambu Lab A1 0.4 PETG"
  ]);
  const resolved = JSON.parse(a1.resolvedJson ?? "{}");
  assert.deepEqual(resolved.nozzle_diameter, ["0.4"]);
  assert.equal(resolved.printer_model, "Bambu Lab A1");
});

test("GET /profile-sets/preview returns a reason for an empty class and never writes", async () => {
  const path = "/api/print/slicing/profile-sets";
  const before = (await app.inject({ method: "GET", url: path })).json();
  const preview = await app.inject({ method: "GET", url: path + "/preview?printerClass=unknown" });
  assert.equal(preview.statusCode, 200);
  assert.equal(preview.json().canCreate, false);
  assert.equal(preview.json().blockers[0].code, "printer_class_unknown");
  assert.deepEqual((await app.inject({ method: "GET", url: path })).json(), before);
});

test("creating a set with a quarantined member is blocked, and approval is refused (409)", async () => {
  // The shipped catalog quarantines nothing any more, so the offending member is
  // recorded here exactly as the importer records one it cannot resolve: status
  // `quarantined`, a `missing_parent` blocker, no resolved settings. Detecting a
  // defective preset is the importer's job and is covered there
  // (presetImportService.test.ts); this test is about the HTTP rule that a set
  // with such a member can neither be valid nor be approved.
  await quarantineMachineRevision("K2 defective export");
  const profiles = (await app.inject({ method: "GET", url: "/api/print/slicing/profiles" })).json().profiles as Array<{
    id: string;
    type: string;
    name: string;
    status: string;
  }>;
  // One bad member is all the rule needs; the other two are active.
  const machine = profiles.find((p) => p.type === "machine" && p.status === "quarantined");
  const process = profiles.find((p) => p.type === "process" && p.status === "active");
  const filament = profiles.find((p) => p.type === "filament" && p.status === "active");
  assert.ok(machine && process && filament);

  const create = await app.inject({
    method: "POST",
    url: "/api/print/slicing/profile-sets",
    headers: { authorization: `Bearer ${TOKEN}` },
    // A class target (not a concrete printerId) — this test's empty farm has no
    // printers, and a set's block here comes from its quarantined MEMBER, not its
    // target. (A concrete printerId is now validated to exist; see the profile tests.)
    payload: { name: "blocked set", machine: machine.id, process: process.id, filament: filament.id, printerClass: "k2" }
  });
  assert.equal(create.statusCode, 200);
  const setId = create.json().set.id;
  assert.equal(create.json().set.validation, "blocked");

  const approve = await app.inject({
    method: "POST",
    url: `/api/print/slicing/profile-sets/${setId}/approve`,
    headers: { authorization: `Bearer ${TOKEN}` }
  });
  assert.equal(approve.statusCode, 409);
});

test("mutations require the API token and reject a foreign Origin (CSRF)", async () => {
  const noToken = await app.inject({ method: "POST", url: "/api/print/slicing/presets/import" });
  assert.equal(noToken.statusCode, 401);

  const foreign = await app.inject({
    method: "POST",
    url: "/api/print/slicing/slice",
    headers: { authorization: `Bearer ${TOKEN}`, origin: "http://evil.example", host: "farm.local" },
    payload: { artifactId: "x", profileSetId: "y" }
  });
  assert.equal(foreign.statusCode, 403);
});

test("slicing endpoints never expose the legacy queue (it stays empty)", async () => {
  const q = await app.inject({ method: "GET", url: "/api/print/queue" });
  assert.deepEqual(q.json().queue, []);
});

/**
 * Writes a quarantined machine revision into this test's own queue.db (a second
 * connection). Imported lazily, like everything else here: env freezes on first
 * import, and a hoisted static import would freeze it before the paths above are set.
 */
async function quarantineMachineRevision(name: string): Promise<void> {
  const { ID_PREFIX, newId } = await import("../../domain/print/ids");
  const { openPrintQueueStore } = await import("../../infra/db/store");
  const store = openPrintQueueStore(path.join(TMP, "queue.db"));
  try {
    const raw = JSON.stringify({ name, type: "machine", inherits: "Creality K2 0.4 nozzle (missing)" });
    const iso = new Date().toISOString();
    store.repositories.profileRevisions.insert({
      id: newId(ID_PREFIX.profileRevision),
      logicalId: `machine:${name}`,
      type: "machine",
      name,
      inherits: "Creality K2 0.4 nozzle (missing)",
      status: "quarantined",
      rawJson: raw,
      rawSha256: createHash("sha256").update(raw).digest("hex"),
      resolvedJson: null,
      resolvedSha256: null,
      orcaVersion: "2.3.0",
      source: null,
      warnings: [],
      blockers: [{ code: "missing_parent", message: "родитель «Creality K2 0.4 nozzle (missing)» не найден" }],
      createdAt: iso,
      updatedAt: iso,
      version: 1,
      metadata: {}
    });
  } finally {
    store.close();
  }
}
