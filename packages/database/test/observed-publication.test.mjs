import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import process from "node:process";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, URL } from "node:url";
import pg from "pg";
import { isolatedPostgres, requireIsolatedDatabaseUrl } from "./helpers/isolated-postgres.mjs";
import {
  configFor,
  hashConfig,
  loginUrl,
  scopeFor,
  sourceFixtures,
} from "./helpers/mock-platform-fixture.mjs";
import {
  beginControl,
  grantControl,
  operatorControl,
  waitLock,
} from "./helpers/mock-source-control-fixture.mjs";
import { CONTROL, outcome } from "./helpers/mock-source-control-race-fixture.mjs";
import { scopeValues, sourceTransaction } from "./helpers/mock-source-lease-fixture.mjs";

const databaseRoot = new URL("../", import.meta.url);
const migrationRoot = new URL("prisma/migrations/", databaseRoot);
const model = "mock-business-observed-v1";
const v3 = "mock-source-v3";
const principal = "source-human";
const attesterLogin = "observed_certificate_attester_login";
const publisherLogin = "observed_certificate_publisher_login";
const consumerLogin = "observed_certificate_consumer_login";
const combinedLogin = "observed_certificate_combined_login";
const clockNow = "2026-01-05T00:00:00.000Z";
const windowStart = "2026-01-01T00:00:00.000Z";
const windowEnd = "2026-01-03T00:00:00.000Z";
const bounded = {
  denied: { code: "42501", message: "Observed scope access denied" },
  invalid: { code: "22023", message: "Invalid observed source input" },
  unavailable: { code: "OP001", message: "Observed source unavailable" },
  conflict: { code: "OP002", message: "Observed source conflict" },
  version: { code: "OP003", message: "Observed source version mismatch" },
};

test("observed publication storage is one additive SQL-only migration", async () => {
  const names = await readdir(migrationRoot);
  const matches = names.filter((name) => /^\d{14}_observed_publication_certificate$/u.test(name));
  assert.equal(matches.length, 1);
  const migration = await readFile(new URL(matches[0] + "/migration.sql", migrationRoot), "utf8");
  assert.match(migration, /CREATE SCHEMA observed_publication;/u);
  const schema = await readFile(new URL("prisma/schema.prisma", databaseRoot), "utf8");
  assert.doesNotMatch(schema, /@@schema\("observed_publication"\)/u);
});

async function connect(state, url) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  state.clients.push(client);
  await client.query("SET statement_timeout='15s'");
  return client;
}

function prisma(url, args) {
  return execFileSync(
    process.execPath,
    [fileURLToPath(new URL("node_modules/prisma/build/index.js", databaseRoot)), ...args],
    {
      cwd: fileURLToPath(databaseRoot),
      env: {
        ...process.env,
        DATABASE_URL: requireIsolatedDatabaseUrl(url),
        DOTENV_CONFIG_OVERRIDE: "false",
      },
      encoding: "utf8",
      windowsHide: true,
      stdio: "pipe",
    },
  );
}

async function createLogins(admin) {
  const capabilities = [
    [attesterLogin, "shopmate_observed_source_attester"],
    [publisherLogin, "shopmate_observed_publisher"],
    [consumerLogin, "shopmate_observed_consumer"],
    [combinedLogin, "shopmate_observed_source_attester"],
    [combinedLogin, "shopmate_observed_publisher"],
  ];
  for (const [login, capability] of capabilities) {
    if (!(await admin.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [login])).rowCount) {
      await admin.query("CREATE ROLE " + login + " LOGIN NOSUPERUSER NOBYPASSRLS");
    }
    await admin.query("GRANT " + capability + " TO " + login);
  }
  await admin.query("ALTER ROLE " + attesterLogin + " SET timezone='Pacific/Auckland'");
}

function bindingFor(scope) {
  const { organizationId, workspaceId, storeId, connectionId, externalStoreId } = scope;
  return { organizationId, workspaceId, storeId, connectionId, externalStoreId };
}

async function insertScope(state, scope) {
  const binding = bindingFor(scope);
  const result = await state.admin.query(
    'INSERT INTO public.observed_scopes ("organizationId","workspaceId","storeId","connectionId","externalStoreId",generation) VALUES ($1,$2,$3,$4,$5,$6) RETURNING "scopeId"',
    [...Object.values(binding), scope.generation],
  );
  return { scope, binding, id: result.rows[0].scopeId };
}

async function grant(state, context, login = attesterLogin, capability = "ATTEST_SOURCE") {
  const result = await state.admin.query(
    'INSERT INTO public.observed_principal_grants ("scopeId","organizationId","databaseRole","principalUserId",capability,"allowedDomains","expiresAt") VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp()+interval \'1 hour\') RETURNING "grantId"',
    [context.id, context.scope.organizationId, login, principal, capability, ["LISTING"]],
  );
  return result.rows[0].grantId;
}

async function admitRuntime(state, scope, version = v3) {
  const config =
    version === v3
      ? { modelVersion: model, ...configFor(scope), scenarioPlan: null }
      : configFor(scope);
  const hash = hashConfig(config);
  const updated = await operatorControl(
    state.control,
    'UPDATE demo."DemoCommerceSession" SET config=$2,"configHash"=$3,"generatorVersion"=$4,"clockNow"=$5,"clockRevision"=1,revision=revision+1 WHERE id=$1',
    [scope.sessionId, config, hash, version, clockNow],
    scope,
  );
  assert.equal(updated.rowCount, 1);
  const inserted = await sourceTransaction(
    state.worker,
    scope,
    "CLAIM",
    () =>
      state.worker.query(
        'INSERT INTO mock_platform."Runtime" ("sessionId",generation,"organizationId","workspaceId","storeId","connectionId","externalStoreId","sourceConfig","configHash","generatorVersion","runtimeVersion","openingAt","baselineEnd") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,\'mock-runtime-v2\',$11::timestamp,$12::timestamp)',
        [
          ...scopeValues(scope),
          config,
          hash,
          version,
          config.historyStart,
          "2026-01-30T16:00:00.000Z",
        ],
      ),
    null,
    "source-grant-" + scope.sessionId.slice("source-session-".length),
  );
  assert.equal(inserted.rowCount, 1);
  return hash;
}

async function prepare(state) {
  state.server = await isolatedPostgres();
  state.owner = await connect(state, state.server.url);
  await state.owner.query('CREATE DATABASE "shopmate_tenant_test_observedcertificate"');
  state.created = true;
  const url = new URL(state.server.url);
  url.pathname = "/shopmate_tenant_test_observedcertificate";
  state.url = requireIsolatedDatabaseUrl(url.toString());
  prisma(state.url, ["migrate", "deploy"]);
  state.admin = await connect(state, state.url);
  await sourceFixtures(state.admin);
  await grantControl(state.admin, "source_control_login");
  await createLogins(state.admin);
  state.control = await connect(state, loginUrl(state.url, "source_control_login"));
  state.worker = await connect(state, loginUrl(state.url, "source_worker_login"));
  state.attester = await connect(state, loginUrl(state.url, attesterLogin));
  state.publisher = await connect(state, loginUrl(state.url, publisherLogin));
  state.consumer = await connect(state, loginUrl(state.url, consumerLogin));
  state.combined = await connect(state, loginUrl(state.url, combinedLogin));
  state.current = await insertScope(state, scopeFor());
  state.current.configHash = await admitRuntime(state, state.current.scope);
  state.current.grant = await grant(state, state.current);
  state.current.publisherGrant = await grant(state, state.current, publisherLogin, "PUBLISH");
  state.current.consumerGrant = await grant(state, state.current, consumerLogin, "CONSUME");
  state.current.combinedGrant = await grant(state, state.current, combinedLogin);
  state.legacy = await insertScope(state, scopeFor("a2"));
  state.legacy.configHash = await admitRuntime(state, state.legacy.scope, "mock-source-v1");
  state.legacy.grant = await grant(state, state.legacy);
}

async function shutdown(state) {
  const closures = await Promise.allSettled(
    state.clients.filter((client) => client !== state.owner).map((client) => client.end()),
  );
  try {
    if (state.created)
      await state.owner.query('DROP DATABASE "shopmate_tenant_test_observedcertificate"');
  } finally {
    await state.owner?.end();
    await state.server?.stop();
  }
  for (const closure of closures) if (closure.status === "rejected") throw closure.reason;
}

async function stageManifest(client, context, overrides = {}) {
  const request = {
    binding: context.binding,
    generation: context.scope.generation,
    principal,
    grant: context.grant,
    domain: "LISTING",
    kind: "SKU",
    subject: "certified-sku",
    start: windowStart,
    end: windowEnd,
    through: clockNow,
    model,
    configHash: context.configHash,
    producer: "causal-listing-v1",
    pages: 2,
    ...overrides,
  };
  const result = await client.query(
    "SELECT observed_publication.stage_manifest($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) AS manifest",
    Object.values(request),
  );
  return result.rows[0].manifest;
}

function stagePage(client, context, manifest, index, records) {
  return client.query("SELECT observed_publication.stage_page($1,$2,$3,$4,$5)", [
    manifest,
    principal,
    context.grant,
    index,
    Buffer.from(records),
  ]);
}

async function stageTerminal(client, context, manifest, eligible, covered) {
  const result = await client.query(
    "SELECT observed_publication.stage_terminal($1,$2,$3,$4,$5) AS coverage",
    [manifest, principal, context.grant, eligible, covered],
  );
  return result.rows[0].coverage;
}

function listingBytes(context, sequence, patch = {}) {
  const time = "2026-01-02T00:00:00.000Z";
  const sku = patch.subject?.externalSkuId ?? "certified-sku";
  const payload =
    '{"externalSkuId":' +
    JSON.stringify(sku) +
    ', "listedAt":"' +
    time +
    '", "effectiveAt":"' +
    time +
    '", "fromStatus":"UNLISTED", "toStatus":"LISTED"}';
  const fact = {
    schemaVersion: 1,
    ledgerVersion: "observed-facts-v1",
    binding: context.binding,
    generation: context.scope.generation,
    domain: "LISTING",
    subject: { kind: "SKU", externalSkuId: sku },
    factId: "listing-" + sequence,
    sequence,
    priorVersion: null,
    sourceVersion: "observed-v1:g:0:e:" + sequence,
    producerVersion: "causal-listing-v1",
    modelVersion: model,
    occurredAt: time,
    observedAt: time,
    payloadHash: createHash("sha256").update(payload).digest("hex"),
    ...patch,
  };
  return "[" + JSON.stringify(fact).slice(0, -1) + ',"payload":' + payload + "}]";
}

function schemaParity(state) {
  const result = prisma(state.url, [
    "migrate",
    "diff",
    "--from-config-datasource",
    "--to-schema",
    "prisma/schema.prisma",
    "--exit-code",
    "--script",
  ]);
  assert.match(result, /This is an empty migration/u);
}

async function assertPrivate(state) {
  const relations = [
    "source_manifests",
    "source_pages",
    "source_fact_ids",
    "source_fact_versions",
    "source_terminals",
    "certificates",
    "certificate_pages",
  ];
  const sql = "SELECT has_table_privilege($1,$2,$3) AS permitted";
  for (const relation of relations) {
    for (const login of [attesterLogin, publisherLogin, consumerLogin]) {
      for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"]) {
        const result = await state.admin.query(sql, [
          login,
          "observed_publication." + relation,
          privilege,
        ]);
        assert.equal(result.rows[0].permitted, false, relation + " " + privilege);
      }
    }
  }
  for (const client of [state.publisher, state.consumer]) {
    await assert.rejects(stageManifest(client, state.current), { code: "42501" });
  }
}

async function assertAuthority(state) {
  const context = state.current;
  for (const overrides of [
    { grant: randomUUID() },
    { grant: null },
    { principal: "source-worker" },
    { domain: "PRICE" },
    { generation: 1 },
    { binding: { ...context.binding, externalStoreId: "different" } },
  ]) {
    await assert.rejects(stageManifest(state.attester, context, overrides), bounded.denied);
  }
  await assert.rejects(
    stageManifest(state.combined, context, { grant: context.combinedGrant }),
    bounded.denied,
  );
  await assert.rejects(stageManifest(state.attester, state.legacy), bounded.unavailable);
  await assert.rejects(
    stageManifest(state.attester, context, { configHash: "0".repeat(64) }),
    bounded.version,
  );
  await assert.rejects(
    stageManifest(state.attester, context, { through: "2026-01-06T00:00:00.000Z" }),
    bounded.invalid,
  );
}

async function assertInvalidPages(state) {
  const context = state.current;
  const manifest = await stageManifest(state.attester, context, { through: windowEnd });
  const original = listingBytes(context, 1);
  const alternatePayload = original.replace('LISTED"}', 'DELISTED"}');
  const nestedDuplicate = original.replace(
    '"fromStatus":"UNLISTED"',
    '"fromStatus":"UNLISTED","fromStatus":"UNLISTED"',
  );
  const payloadAt = nestedDuplicate.indexOf('"payload":') + '"payload":'.length;
  const digest = createHash("sha256").update(nestedDuplicate.slice(payloadAt, -2)).digest("hex");
  const duplicateWithMatchingHash = nestedDuplicate.replace(
    /"payloadHash":"[a-f0-9]{64}"/u,
    '"payloadHash":"' + digest + '"',
  );
  for (const rejected of [
    alternatePayload,
    duplicateWithMatchingHash,
    original.replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1'),
    listingBytes(context, 1, { observedAt: clockNow }),
    "[]",
    Buffer.from([0x5b, 0xff, 0x5d]),
  ]) {
    await assert.rejects(
      stagePage(state.attester, context, manifest, 0, rejected),
      bounded.invalid,
    );
  }
  await assert.rejects(stagePage(state.attester, context, manifest, 0, " ".repeat(1048577)), {
    code: "22003",
    message: "Observed source bound exceeded",
  });
}

async function assertStaging(state) {
  const context = state.current;
  const manifest = await stageManifest(state.attester, context);
  assert.equal(await stageManifest(state.attester, context), manifest);
  await assert.rejects(stageManifest(state.attester, context, { pages: 3 }), bounded.conflict);
  const original = listingBytes(context, 1);
  await assert.rejects(stagePage(state.attester, context, manifest, 1, original), bounded.conflict);
  await stagePage(state.attester, context, manifest, 0, original);
  await assert.rejects(stageTerminal(state.attester, context, manifest, 2, 2), bounded.unavailable);
  await assert.rejects(stagePage(state.attester, context, manifest, 1, original), bounded.conflict);
  await stagePage(state.attester, context, manifest, 1, listingBytes(context, 4));
  assert.equal(await stageTerminal(state.attester, context, manifest, 3, 2), 6666);
  assert.equal(await stageTerminal(state.attester, context, manifest, 3, 2), 6666);
  await assert.rejects(stageTerminal(state.attester, context, manifest, 3, 3), bounded.conflict);
  await assert.rejects(
    stagePage(state.attester, { ...context, grant: randomUUID() }, manifest, 0, original),
    bounded.denied,
  );
  await stagePage(state.attester, context, manifest, 0, original);
  await assert.rejects(
    stagePage(state.attester, context, manifest, 0, listingBytes(context, 2)),
    bounded.conflict,
  );
  const stored = await state.admin.query(
    "SELECT records_bytes FROM observed_publication.source_pages WHERE manifest_id=$1 AND page_index=0",
    [manifest],
  );
  assert.deepEqual(stored.rows[0].records_bytes, Buffer.from(original));
}

async function assertManifestFactIdentity(state) {
  const context = state.current;
  const first = listingBytes(context, 1);
  const repeated = listingBytes(context, 4, {
    factId: "listing-1",
    priorVersion: "observed-v1:g:0:e:1",
  });
  const corrected = listingBytes(context, 4);
  const manifest = await stageManifest(state.attester, context, {
    start: "2026-01-01T10:00:00.000Z",
  });
  await stagePage(state.attester, context, manifest, 0, first);
  await assert.rejects(stagePage(state.attester, context, manifest, 1, repeated), bounded.conflict);
  await assert.rejects(stageTerminal(state.attester, context, manifest, 2, 2), bounded.unavailable);
  await stagePage(state.attester, context, manifest, 1, corrected);
  assert.equal(await stageTerminal(state.attester, context, manifest, 2, 2), 10000);
  await stagePage(state.attester, context, manifest, 1, corrected);
  const pages = await state.admin.query(
    "SELECT records_bytes, fact_id FROM observed_publication.source_pages JOIN observed_publication.source_fact_ids USING (manifest_id,page_index) WHERE manifest_id=$1 ORDER BY page_index",
    [manifest],
  );
  assert.deepEqual(
    pages.rows.map((page) => page.records_bytes),
    [Buffer.from(first), Buffer.from(corrected)],
  );

  assert.deepEqual(
    pages.rows.map((page) => page.fact_id),
    ["listing-1", "listing-4"],
  );

  await assertRetainedManifestFacts(state, first, corrected);
}

async function assertRetainedManifestFacts(state, first, second) {
  const { attester, current } = state;
  const other = await stageManifest(attester, current, {
    start: "2026-01-01T10:00:00.000Z",
    through: windowEnd,
  });
  await stagePage(attester, current, other, 0, first);
  await stagePage(attester, current, other, 1, second);
  assert.equal(await stageTerminal(attester, current, other, 2, 2), 10000);
}

function stageIdentityManifest(state, minute, subject = "certified-sku", through = clockNow) {
  return stageManifest(state.attester, state.current, {
    start: "2026-01-01T00:" + String(minute).padStart(2, "0") + ":00.000Z",
    subject,
    through,
    pages: 1,
  });
}

async function assertScopedVersionIdentity(state) {
  const { attester, current } = state;
  const original = listingBytes(current, 70);
  const first = await stageIdentityManifest(state, 10);
  await stagePage(attester, current, first, 0, original);
  assert.equal(await stageTerminal(attester, current, first, 1, 1), 10000);
  const second = await stageIdentityManifest(state, 11, "certified-sku", windowEnd);
  for (const fork of [
    listingBytes(current, 70, { factId: "fork-70" }),
    listingBytes(current, 70, { observedAt: "2026-01-02T01:00:00.000Z" }),
  ]) {
    await assert.rejects(stagePage(attester, current, second, 0, fork), bounded.conflict);
  }
  await stagePage(attester, current, second, 0, original);
  assert.equal(await stageTerminal(attester, current, second, 1, 1), 10000);
}

async function assertKnownSourcePredecessor(state) {
  const { attester, current } = state;
  const first = await stageIdentityManifest(state, 12);
  await stagePage(attester, current, first, 0, listingBytes(current, 80));
  const next = await stageIdentityManifest(state, 13);
  const priorVersion = "observed-v1:g:0:e:80";
  await assert.rejects(
    stagePage(attester, current, next, 0, listingBytes(current, 82, { priorVersion })),
    bounded.conflict,
  );
  const otherSubject = await stageIdentityManifest(state, 14, "other-sku");
  const wrongSubject = listingBytes(current, 82, {
    factId: "listing-80",
    priorVersion,
    subject: { kind: "SKU", externalSkuId: "other-sku" },
  });
  await assert.rejects(
    stagePage(attester, current, otherSubject, 0, wrongSubject),
    bounded.conflict,
  );
  const correction = listingBytes(current, 82, { factId: "listing-80", priorVersion });
  await stagePage(attester, current, next, 0, correction);
  assert.equal(await stageTerminal(attester, current, next, 1, 1), 10000);
}

async function assertLaterSourcePredecessor(state) {
  const { attester, current } = state;
  const child = await stageIdentityManifest(state, 15);
  const correction = listingBytes(current, 85, {
    factId: "projected-84",
    priorVersion: "observed-v1:g:0:e:84",
  });
  await stagePage(attester, current, child, 0, correction);
  assert.equal(await stageTerminal(attester, current, child, 1, 1), 10000);
  const other = await stageIdentityManifest(state, 20);
  const competing = listingBytes(current, 86, {
    factId: "other-projected-84",
    priorVersion: "observed-v1:g:0:e:84",
  });
  await assert.rejects(stagePage(attester, current, other, 0, competing), bounded.conflict);
  const parent = await stageIdentityManifest(state, 16);
  await assert.rejects(
    stagePage(attester, current, parent, 0, listingBytes(current, 84)),
    bounded.conflict,
  );
  const predecessor = listingBytes(current, 84, { factId: "projected-84" });
  await stagePage(attester, current, parent, 0, predecessor);
  assert.equal(await stageTerminal(attester, current, parent, 1, 1), 10000);
}

async function assertSourceBranchUniqueness(state) {
  const { attester, current } = state;
  const first = await stageIdentityManifest(state, 17);
  const root = listingBytes(current, 90);
  await stagePage(attester, current, first, 0, root);
  const second = await stageIdentityManifest(state, 18);
  const priorVersion = "observed-v1:g:0:e:90";
  const successor = listingBytes(current, 91, { factId: "listing-90", priorVersion });
  await stagePage(attester, current, second, 0, successor);
  const fork = await stageIdentityManifest(state, 19);
  for (const competing of [
    listingBytes(current, 92, { factId: "listing-90" }),
    listingBytes(current, 92, { factId: "listing-90", priorVersion }),
  ]) {
    await assert.rejects(stagePage(attester, current, fork, 0, competing), bounded.conflict);
  }
  await stagePage(attester, current, fork, 0, successor);
  assert.equal(await stageTerminal(attester, current, fork, 1, 1), 10000);
}

async function assertGuardScopeLink(state) {
  const insert =
    "INSERT INTO observed_publication.source_manifests " +
    "(scope_id,domain,subject_kind,subject_id,period_start,period_end,through,model_version,config_hash,producer_version,page_count) " +
    "VALUES ($1,'SYNC_TRANSITION','CONNECTION',$2,$3,$4,$5,$6,$7,'test-producer',1)";
  const context = state.current;
  for (const [id, connection] of [
    [randomUUID(), context.binding.connectionId],
    [context.id, "different-connection"],
  ]) {
    await state.admin.query("BEGIN");
    try {
      await state.admin.query("SET LOCAL ROLE shopmate_observed_guard");
      await assert.rejects(
        state.admin.query(insert, [
          id,
          connection,
          windowStart,
          windowEnd,
          clockNow,
          model,
          context.configHash,
        ]),
        { code: "23503", constraint: "observed_source_manifests_scope" },
      );
    } finally {
      await state.admin.query("ROLLBACK");
    }
  }
}

async function assertMeasuredEmpty(state) {
  const context = state.current;
  const manifest = await stageManifest(state.attester, context, { pages: 1, subject: "empty-sku" });
  await assert.rejects(stageTerminal(state.attester, context, manifest, 0, 0), bounded.unavailable);
  await stagePage(state.attester, context, manifest, 0, "[]");
  assert.equal(await stageTerminal(state.attester, context, manifest, 0, 0), 10000);
  for (const [relation, action] of [
    ["source_manifests", "UPDATE observed_publication.source_manifests SET page_count=2"],
    ["source_pages", "DELETE FROM observed_publication.source_pages"],
    ["source_fact_ids", "DELETE FROM observed_publication.source_fact_ids"],
    ["source_fact_versions", "DELETE FROM observed_publication.source_fact_versions"],
    ["source_terminals", "TRUNCATE observed_publication.source_terminals CASCADE"],
    ["certificates", "DELETE FROM observed_publication.certificates"],
    ["certificate_pages", "TRUNCATE observed_publication.certificate_pages"],
  ]) {
    await assert.rejects(
      state.admin.query(action),
      {
        code: "23514",
        constraint: "observed_history_immutable",
      },
      relation,
    );
  }
}

async function assertExpiryWhileWaiting(state) {
  const context = state.current;
  const expiry = await state.admin.query(
    'UPDATE public.observed_principal_grants SET "expiresAt"=clock_timestamp()+interval \'2 seconds\' WHERE "grantId"=$1 RETURNING "expiresAt"',
    [context.grant],
  );
  await beginControl(state.control, context.scope.sessionId);
  const pending = outcome(stageManifest(state.attester, context, { subject: "expired-sku" }));
  try {
    await waitLock(state.admin, CONTROL, false, state.attester.processID);
    assert.ok(expiry.rows[0].expiresAt.getTime() > Date.now());
    await delay(Math.max(0, expiry.rows[0].expiresAt.getTime() - Date.now()) + 50);
    await state.control.query("COMMIT");
    assert.equal((await pending).error?.code, "42501");
  } finally {
    await state.control.query("ROLLBACK");
    await pending;
    await state.admin.query(
      'UPDATE public.observed_principal_grants SET "expiresAt"=clock_timestamp()+interval \'1 hour\' WHERE "grantId"=$1',
      [context.grant],
    );
  }
}

function setGrantActive(state, active) {
  return state.admin.query(
    'UPDATE public.observed_principal_grants SET active=$2 WHERE "grantId"=$1',
    [state.current.grant, active],
  );
}

async function assertRevocationFirst(state) {
  const context = state.current;
  await beginControl(state.control, context.scope.sessionId);
  const pending = outcome(stageManifest(state.attester, context, { subject: "revoked-first-sku" }));
  try {
    await waitLock(state.admin, CONTROL, false, state.attester.processID);
    await setGrantActive(state, false);
    await state.control.query("COMMIT");
    assert.equal((await pending).error?.code, "42501");
  } finally {
    await state.control.query("ROLLBACK");
    await pending;
    await setGrantActive(state, true);
  }
}

async function waitForGrantBlocker(state, pid) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const result = await state.owner.query("SELECT pg_blocking_pids($1) AS blockers", [
      state.admin.processID,
    ]);
    if (result.rows[0].blockers.includes(pid)) return;
    await delay(20);
  }
  assert.fail("expected the observed operation to hold the grant lock");
}

async function assertStagingFirst(state) {
  const context = state.current;
  const request = { subject: "staged-first-sku" };
  let revocation;
  await state.attester.query("BEGIN");
  try {
    const manifest = await stageManifest(state.attester, context, request);
    revocation = outcome(setGrantActive(state, false));
    await waitForGrantBlocker(state, state.attester.processID);
    await state.attester.query("COMMIT");
    assert.ifError((await revocation).error);
    const stored = await state.admin.query(
      "SELECT 1 FROM observed_publication.source_manifests WHERE manifest_id=$1",
      [manifest],
    );
    assert.equal(stored.rowCount, 1);
    await assert.rejects(stageManifest(state.attester, context, request), bounded.denied);
  } finally {
    await state.attester.query("ROLLBACK");
    await revocation;
    await setGrantActive(state, true);
  }
}

const clockAfter = "2026-01-06T00:00:00.000Z";
const wrongHash = "0".repeat(64);
const publicationMissing = { code: "OP004", message: "Observed publication not found" };
const exceeded = { code: "22003", message: "Observed source bound exceeded" };

function publicationRequest(context, subject, overrides = {}) {
  return {
    binding: context.binding,
    generation: context.scope.generation,
    domain: "LISTING",
    subject: { kind: "SKU", externalSkuId: subject },
    window: {
      periodStart: windowStart,
      periodEnd: windowEnd,
      timezone: "Asia/Shanghai",
      currency: "CNY",
    },
    grantId: context.publisherGrant,
    modelVersion: model,
    configHash: context.configHash,
    through: clockNow,
    expectedSequence: 1,
    ...overrides,
  };
}

function pageRequest(publication, grantId, pageIndex) {
  const { binding, generation, domain, subject, window, publicationId, publicationHash } =
    publication;
  return {
    binding,
    generation,
    domain,
    subject,
    window,
    publicationId,
    publicationHash,
    grantId,
    pageIndex,
  };
}

async function publish(client, request, user = principal) {
  const result = await client.query(
    "SELECT observed_publication.publish($1::jsonb,$2::text) AS result",
    [request, user],
  );
  return result.rows[0].result;
}

async function readPage(client, request, user = principal) {
  const result = await client.query(
    "SELECT observed_publication.read_page($1::jsonb,$2::text) AS result",
    [request, user],
  );
  return result.rows[0].result;
}

async function stagePublication(
  state,
  label,
  sequences,
  { through = clockNow, counts, versions = {} } = {},
) {
  const context = state.current;
  const request = publicationRequest(context, label, { through });
  const manifest = await stageManifest(state.attester, context, {
    subject: label,
    through,
    pages: sequences.length || 1,
  });
  const bytes = sequences.map((sequence) =>
    listingBytes(context, sequence, { subject: request.subject, ...versions[sequence] }),
  );
  if (!bytes.length) bytes.push("[  ]");
  for (const [index, body] of bytes.entries()) {
    await stagePage(state.attester, context, manifest, index, body);
  }
  if (counts) await stageTerminal(state.attester, context, manifest, ...counts);
  return { request, manifest, bytes };
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function hashTuple(...fields) {
  return digest("[" + fields.map((field) => JSON.stringify(field)).join(", ") + "]");
}

function partitionHash(publication) {
  const { binding, generation, domain, subject, window } = publication;
  return hashTuple(
    "observed-publication-partition-v1",
    binding.organizationId,
    binding.workspaceId,
    binding.storeId,
    binding.connectionId,
    binding.externalStoreId,
    generation,
    domain,
    subject.kind,
    subject.externalSkuId,
    window.periodStart,
    window.periodEnd,
    window.timezone,
    window.currency,
    publication.through,
    publication.modelVersion,
    publication.configHash,
    publication.producerVersion,
    publication.publicationSequence,
  );
}

function assertCertificateHash(publication) {
  const hash = hashTuple(
    "observed-publication-certificate-v1",
    partitionHash(publication),
    publication.pageCount,
    publication.recordCount,
    publication.chainHash,
    publication.availableAt,
    publication.clockRevision,
    publication.recordedAt,
  );
  assert.equal(publication.publicationHash, hash);
  assert.equal(publication.publicationId, "op-" + hash);
}

function assertPageHashes(publication, first, last, bytes) {
  const partition = partitionHash(publication);
  const firstHash = hashTuple(
    "observed-publication-page-v1",
    partition,
    0,
    null,
    digest(bytes[0]),
    1,
    null,
    null,
    null,
  );
  const lastHash = hashTuple(
    "observed-publication-page-v1",
    partition,
    1,
    firstHash,
    digest(bytes[1]),
    1,
    3,
    2,
    6666,
  );
  assert.equal(first.pageHash, firstHash);
  assert.equal(first.pageId, "opp-" + firstHash);
  assert.equal(last.pageHash, lastHash);
  assert.equal(last.pageId, "opp-" + lastHash);
  assert.equal(publication.chainHash, lastHash);
}

async function certifiedPages(state, bytes, publication) {
  const requests = bytes.map((_, index) =>
    pageRequest(publication, state.current.consumerGrant, index),
  );
  const originals = await Promise.all(requests.map((request) => readPage(state.consumer, request)));
  for (const [index, original] of originals.entries()) {
    assert.ok(original.endsWith(',"records":' + bytes[index] + "}"));
    assert.equal(await readPage(state.consumer, requests[index]), original);
    assert.deepEqual(JSON.parse(original).records, JSON.parse(bytes[index]));
    assert.deepEqual(JSON.parse(original).publication, publication);
  }
  const [first, last] = originals.map((text) => JSON.parse(text));
  assert.equal(first.priorPageHash, null);
  assert.equal(first.expectedCursor, null);
  assert.equal(first.terminalCoverage, null);
  assert.equal(first.nextCursor, "opc-" + first.pageHash);
  assert.equal(last.priorPageHash, first.pageHash);
  assert.equal(last.expectedCursor, first.nextCursor);
  assert.equal(last.nextCursor, null);
  assert.deepEqual(last.terminalCoverage, { coverageBasisPoints: 6666 });
  assertPageHashes(publication, first, last, bytes);
}

function assertCertificateFields(request, publication) {
  const { binding, domain, generation, window, subject, through, modelVersion, configHash } =
    request;
  assert.deepEqual(
    { binding, domain, generation, window, subject, through, modelVersion, configHash },
    Object.fromEntries(
      [
        "binding",
        "domain",
        "generation",
        "window",
        "subject",
        "through",
        "modelVersion",
        "configHash",
      ].map((key) => [key, publication[key]]),
    ),
  );
  assert.equal(publication.availableAt, clockNow);
  assert.equal(publication.clockRevision, 1);
  assert.equal(publication.publicationSequence, 1);
  assert.equal(publication.producerVersion, "causal-listing-v1");
  assert.equal(publication.pageCount, 2);
  assert.equal(publication.recordCount, 2);
}

async function assertCertifiedPublication(state) {
  const { request, manifest, bytes } = await stagePublication(state, "sealed-partial", [100, 101], {
    counts: [3, 2],
  });
  const beforeSeal = Date.now();
  const original = await publish(state.publisher, request);
  const publication = JSON.parse(original);
  assertCertificateFields(request, publication);
  assert.ok(Date.parse(publication.recordedAt) >= beforeSeal - 100);
  assert.ok(Date.parse(publication.recordedAt) <= Date.now() + 100);
  const stored = await state.admin.query(
    "SELECT certificate_bytes FROM observed_publication.certificates WHERE manifest_id=$1",
    [manifest],
  );
  assert.deepEqual(stored.rows[0].certificate_bytes, Buffer.from(original));
  assertCertificateHash(publication);
  await certifiedPages(state, bytes, publication);
  state.certified = { request, original, publication };
}

async function assertExplicitEmpty(state) {
  const { request, bytes } = await stagePublication(state, "sealed-empty", [], { counts: [0, 0] });
  const publication = JSON.parse(await publish(state.publisher, request));
  const text = await readPage(
    state.consumer,
    pageRequest(publication, state.current.consumerGrant, 0),
  );
  const page = JSON.parse(text);
  assert.equal(publication.recordCount, 0);
  assert.equal(publication.pageCount, 1);
  assert.equal(page.priorPageHash, null);
  assert.equal(page.nextCursor, null);
  assert.deepEqual(page.records, []);
  assert.deepEqual(page.terminalCoverage, { coverageBasisPoints: 10000 });
  assert.ok(text.endsWith(',"records":' + bytes[0] + "}"));
  await assert.rejects(
    publish(state.publisher, publicationRequest(state.current, "absent-source")),
    bounded.unavailable,
  );
  const missingTerminal = await stagePublication(state, "no-terminal", [102]);
  await assert.rejects(publish(state.publisher, missingTerminal.request), bounded.unavailable);
}

async function assertRecheckedSource(state) {
  const { request, manifest } = await stagePublication(state, "invalid-stored-stats", [108], {
    counts: [1, 1],
  });
  const before = await certificateGraph(state);
  // Model corrupted persisted metadata with the isolated owner; runtime roles cannot update it.
  await state.admin.query("BEGIN");
  try {
    await state.admin.query("SET LOCAL session_replication_role=replica");
    const updated = await state.admin.query(
      "UPDATE observed_publication.source_pages SET record_count=2 WHERE manifest_id=$1",
      [manifest],
    );
    assert.equal(updated.rowCount, 1);
    await state.admin.query("COMMIT");
  } finally {
    await state.admin.query("ROLLBACK");
  }
  await assert.rejects(publish(state.publisher, request), bounded.conflict);
  assert.deepEqual(await certificateGraph(state), before);
}

async function assertPublicationInputs(state) {
  const request = publicationRequest(state.current, "no-source-inputs");
  for (const patch of [
    { coverageBasisPoints: 10000 },
    { expectedSequence: "1" },
    { expectedSequence: 1.01 },
    { subject: { ...request.subject, oracle: "forged" } },
    { window: { ...request.window, currency: "USD" } },
    { through: "2026-01-03T00:00:00Z" },
    { through: "2026-02-30T00:00:00.000Z" },
  ]) {
    await assert.rejects(publish(state.publisher, { ...request, ...patch }), bounded.invalid);
  }
  await assert.rejects(
    publish(state.publisher, { ...request, expectedSequence: 9007199254740992 }),
    exceeded,
  );
  await assert.rejects(
    publish(state.publisher, { ...request, oversized: "x".repeat(9000) }),
    exceeded,
  );
  await assert.rejects(
    publish(state.publisher, { ...request, through: clockAfter }),
    bounded.invalid,
  );
  await assert.rejects(
    publish(state.publisher, { ...request, configHash: wrongHash }),
    bounded.version,
  );
  await assert.rejects(
    publish(state.publisher, { ...request, modelVersion: "old-model" }),
    bounded.version,
  );
}

async function assertPublicationAuthority(state) {
  const {
    current: context,
    certified: { request },
  } = state;
  for (const patch of [
    { domain: "PRICE" },
    { generation: 1 },
    { binding: { ...request.binding, externalStoreId: "foreign-store" } },
    { grantId: context.consumerGrant },
    { grantId: randomUUID() },
  ]) {
    await assert.rejects(publish(state.publisher, { ...request, ...patch }), bounded.denied);
  }
  await assert.rejects(publish(state.publisher, request, "source-worker"), bounded.denied);
  await assert.rejects(publish(state.consumer, { ...request, grantId: context.consumerGrant }), {
    code: "42501",
  });
  await assert.rejects(publish(state.attester, { ...request, grantId: context.grant }), {
    code: "42501",
  });
}

async function assertReadAuthority(state) {
  const {
    current: context,
    certified: { publication },
  } = state;
  const read = pageRequest(publication, context.consumerGrant, 0);
  await assert.rejects(
    readPage(state.consumer, { ...read, grantId: context.publisherGrant }),
    bounded.denied,
  );
  await assert.rejects(readPage(state.consumer, { ...read, domain: "PRICE" }), bounded.denied);
  await assert.rejects(readPage(state.consumer, { ...read, generation: 1 }), bounded.denied);
  await assert.rejects(
    readPage(state.consumer, { ...read, publicationHash: wrongHash }),
    publicationMissing,
  );
  await assert.rejects(
    readPage(state.consumer, { ...read, subject: { kind: "SKU", externalSkuId: "different" } }),
    publicationMissing,
  );
  await assert.rejects(readPage(state.consumer, { ...read, pageIndex: 2 }), publicationMissing);
  await assert.rejects(readPage(state.consumer, { ...read, pageIndex: 4096 }), bounded.invalid);
  await assert.rejects(readPage(state.attester, { ...read, grantId: context.grant }), {
    code: "42501",
  });
  const fromPublisher = { ...read, grantId: context.publisherGrant };
  assert.equal(
    await readPage(state.publisher, fromPublisher),
    await readPage(state.consumer, read),
  );
}

async function assertPublicationOrdinals(state) {
  const { request, original } = state.certified;
  await assert.rejects(
    publish(state.publisher, { ...request, expectedSequence: 3 }),
    bounded.conflict,
  );
  await assert.rejects(
    publish(state.publisher, { ...request, expectedSequence: 2 }),
    bounded.conflict,
  );
  await assert.rejects(
    publish(state.publisher, { ...request, through: windowEnd }),
    bounded.conflict,
  );
  await assert.rejects(
    publish(state.publisher, { ...request, configHash: wrongHash }),
    bounded.conflict,
  );
  const update = await operatorControl(
    state.control,
    'UPDATE demo."DemoCommerceSession" SET "clockNow"=$2,"clockRevision"=2,revision=revision+1 WHERE id=$1',
    [state.current.scope.sessionId, clockAfter],
    state.current.scope,
  );
  assert.equal(update.rowCount, 1);
  const fresh = await connect(state, loginUrl(state.url, publisherLogin));
  assert.equal(await publish(fresh, request), original);
  await assertSuccessivePublicationLineage(state, fresh);
  assert.equal(await publish(fresh, request), original);
}

async function assertRejectedCompleteOmission(state, publisher, label) {
  const omitted = await stagePublication(state, label, [101], {
    through: "2026-01-05T04:00:00.000Z",
  });
  await assert.rejects(
    stageTerminal(state.attester, state.current, omitted.manifest, 1, 1),
    bounded.conflict,
  );
  await assert.rejects(
    publish(publisher, { ...omitted.request, expectedSequence: 2 }),
    bounded.unavailable,
  );
  assert.equal(await stageTerminal(state.attester, state.current, omitted.manifest, 2, 1), 5000);

  const unrelated = await stagePublication(state, label, [111], {
    through: "2026-01-05T06:00:00.000Z",
  });
  await assert.rejects(
    stageTerminal(state.attester, state.current, unrelated.manifest, 1, 1),
    bounded.conflict,
  );
}

async function stageCorrectedListing(state, label, through, retained = []) {
  return stagePublication(state, label, [...retained, 103], {
    through,
    counts: [2, retained.length + 1],
    versions: {
      103: {
        factId: "listing-101",
        priorVersion: "observed-v1:g:0:e:101",
        observedAt: "2026-01-05T12:00:00.000Z",
      },
    },
  });
}

async function assertSelectedListing(state, certificate, bytes, sequence) {
  const request = pageRequest(certificate, state.current.consumerGrant, 1);
  const text = await readPage(state.consumer, request);
  const page = JSON.parse(text);
  assert.deepEqual(
    page.records.map((fact) => fact.sequence),
    [sequence],
  );
  assert.deepEqual(page.terminalCoverage, { coverageBasisPoints: 10000 });
  assert.ok(text.endsWith(',"records":' + bytes + "}"));
}

async function assertSuccessivePublicationLineage(state, publisher) {
  const label = state.certified.publication.subject.externalSkuId;
  await assertRejectedCompleteOmission(state, publisher, label);
  const stale = await stagePublication(state, label, [101], {
    through: "2026-01-05T20:00:00.000Z",
    counts: [2, 1],
  });
  await stageCorrectedListing(state, label, "2026-01-05T16:00:00.000Z");
  assert.equal(await stageTerminal(state.attester, state.current, stale.manifest, 2, 1), 5000);
  await assert.rejects(
    publish(publisher, { ...stale.request, expectedSequence: 2 }),
    bounded.conflict,
  );
  await assertStaleTerminal(state, label);
  const early = await stagePublication(state, label, [100, 101], {
    through: "2026-01-05T08:00:00.000Z",
    counts: [2, 2],
  });
  const earlyRequest = { ...early.request, expectedSequence: 2 };
  const beforeCorrection = await publish(publisher, earlyRequest);
  await assertSelectedListing(state, JSON.parse(beforeCorrection), early.bytes[1], 101);
  const corrected = await stageCorrectedListing(state, label, clockAfter, [100]);
  const latest = JSON.parse(
    await publish(publisher, { ...corrected.request, expectedSequence: 3 }),
  );
  assert.equal(latest.publicationSequence, 3);
  assert.equal(latest.availableAt, clockAfter);
  assert.equal(latest.clockRevision, 2);
  assert.equal(latest.recordCount, 2);
  assert.notEqual(latest.publicationHash, state.certified.publication.publicationHash);
  assert.equal(corrected.bytes[0], early.bytes[0]);
  await assertSelectedListing(state, latest, corrected.bytes[1], 103);
  assert.equal(await publish(publisher, earlyRequest), beforeCorrection);
}

async function assertStaleTerminal(state, label) {
  const stale = await stagePublication(state, label, [101], {
    through: "2026-01-05T22:00:00.000Z",
  });
  await assert.rejects(
    stageTerminal(state.attester, state.current, stale.manifest, 2, 1),
    bounded.conflict,
  );
}

async function certificateGraph(state) {
  const { rows } = await state.admin.query(
    "SELECT (SELECT count(*)::integer FROM observed_publication.certificates) AS certificates, (SELECT count(*)::integer FROM observed_publication.certificate_pages) AS pages",
  );
  return [rows[0].certificates, rows[0].pages];
}

async function assertDuplicatePublication(state) {
  const { request } = await stagePublication(state, "seal-duplicate", [104], { counts: [1, 1] });
  const other = await connect(state, loginUrl(state.url, publisherLogin));
  const before = await certificateGraph(state);
  await state.publisher.query("BEGIN");
  let pending;
  try {
    const original = await publish(state.publisher, request);
    pending = outcome(publish(other, request));
    await waitLock(state.admin, CONTROL, false, other.processID);
    await state.publisher.query("COMMIT");
    assert.equal((await pending).result, original);
    assert.deepEqual(
      await certificateGraph(state),
      before.map((count) => count + 1),
    );
  } finally {
    await state.publisher.query("ROLLBACK");
    await pending;
  }
}

function setCapabilityGrant(state, id, active) {
  return state.admin.query(
    'UPDATE public.observed_principal_grants SET active=$2 WHERE "grantId"=$1',
    [id, active],
  );
}

async function assertPublicationRevokedFirst(state) {
  const { request } = await stagePublication(state, "seal-revoked", [105], { counts: [1, 1] });
  const before = await certificateGraph(state);
  await beginControl(state.control, state.current.scope.sessionId);
  const pending = outcome(publish(state.publisher, request));
  try {
    await waitLock(state.admin, CONTROL, false, state.publisher.processID);
    await setCapabilityGrant(state, request.grantId, false);
    await state.control.query("COMMIT");
    assert.equal((await pending).error?.code, "42501");
    assert.deepEqual(await certificateGraph(state), before);
  } finally {
    await state.control.query("ROLLBACK");
    await pending;
    await setCapabilityGrant(state, request.grantId, true);
  }
}

async function assertPublicationCommitsFirst(state) {
  const { request } = await stagePublication(state, "seal-before-revocation", [106], {
    counts: [1, 1],
  });
  const before = await certificateGraph(state);
  let revocation;
  await state.publisher.query("BEGIN");
  try {
    const original = await publish(state.publisher, request);
    assert.ok(original);
    revocation = outcome(setCapabilityGrant(state, request.grantId, false));
    await waitForGrantBlocker(state, state.publisher.processID);
    await state.publisher.query("COMMIT");
    assert.ifError((await revocation).error);
    assert.deepEqual(
      await certificateGraph(state),
      before.map((count) => count + 1),
    );
    await assert.rejects(publish(state.publisher, request), bounded.denied);
  } finally {
    await state.publisher.query("ROLLBACK");
    await revocation;
    await setCapabilityGrant(state, request.grantId, true);
  }
}

async function setExpiry(state, id, duration) {
  const result = await state.admin.query(
    'UPDATE public.observed_principal_grants SET "expiresAt"=clock_timestamp()+$2::interval WHERE "grantId"=$1 RETURNING "expiresAt"',
    [id, duration],
  );
  return result.rows[0].expiresAt.getTime();
}

async function assertDeniedAfterExpiry(state, client, grantId, operation) {
  await beginControl(state.control, state.current.scope.sessionId);
  const expiry = await setExpiry(state, grantId, "2 seconds");
  const pending = outcome(operation());
  try {
    await waitLock(state.admin, CONTROL, false, client.processID);
    assert.ok(expiry > Date.now());
    await delay(Math.max(0, expiry - Date.now()) + 50);
    await state.control.query("COMMIT");
    assert.equal((await pending).error?.code, "42501");
  } finally {
    await state.control.query("ROLLBACK");
    await pending;
    await setExpiry(state, grantId, "1 hour");
  }
}

async function assertPublicationExpiry(state) {
  const { request } = await stagePublication(state, "seal-expiry", [107], { counts: [1, 1] });
  const before = await certificateGraph(state);
  await assertDeniedAfterExpiry(state, state.publisher, request.grantId, () =>
    publish(state.publisher, request),
  );
  assert.deepEqual(await certificateGraph(state), before);
  const read = pageRequest(state.certified.publication, state.current.consumerGrant, 0);
  await assertDeniedAfterExpiry(state, state.consumer, read.grantId, () =>
    readPage(state.consumer, read),
  );
}

function typedFailure(code) {
  return { ok: false, error: { code } };
}

async function assertRejectedPublishRequests(publisher, request) {
  const unsupportedModel = { ...request, modelVersion: "mock-business-observed-v0" };
  const unsafeOrdinal = { ...request, expectedSequence: Number.MAX_SAFE_INTEGER + 1 };
  const cases = [
    [unsupportedModel, "VERSION_MISMATCH"],
    [unsafeOrdinal, "OVERFLOW"],
    [null, "INVALID_INPUT"],
    [{ ...request, pageCount: 1 }, "INVALID_INPUT"],
    [{ ...request, modelVersion: 1 }, "INVALID_INPUT"],
    [{ ...request, modelVersion: " old-model " }, "INVALID_INPUT"],
    [{ ...request, modelVersion: "" }, "INVALID_INPUT"],
    [{ ...request, expectedSequence: "9007199254740992" }, "INVALID_INPUT"],
    [{ ...request, expectedSequence: Infinity }, "INVALID_INPUT"],
    [{ ...request, expectedSequence: 1.5 }, "INVALID_INPUT"],
    [{ ...unsupportedModel, through: windowStart }, "INVALID_INPUT"],
    [{ ...unsafeOrdinal, pageCount: 1 }, "INVALID_INPUT"],
  ];
  const results = await Promise.all(cases.map(([input]) => publisher.publishObserved(input)));
  assert.deepEqual(
    results,
    cases.map(([, code]) => typedFailure(code)),
  );
}

async function assertStrictFacade(state) {
  const { createObservedPublisher } = await import(
    "../dist/src/observations/observed-publication.js"
  );
  let checkouts = 0;
  const pool = {
    connect: () => {
      checkouts += 1;
      throw new Error("Unexpected checkout");
    },
  };
  assert.throws(() => createObservedPublisher({ pool, principalUserId: " `x`" }), TypeError);
  const publisher = createObservedPublisher({ pool, principalUserId: principal });
  const request = publicationRequest(state.current, "typed-inputs");
  const read = pageRequest(
    { ...request, publicationId: "opaque", publicationHash: wrongHash },
    state.current.consumerGrant,
    0,
  );
  await assertRejectedPublishRequests(publisher, request);
  for (const rejected of [
    { ...read, grantId: {} },
    { ...read, pageIndex: -1 },
    { ...read, terminalCoverage: null },
  ]) {
    assert.deepEqual(await publisher.readPublishedPage(rejected), typedFailure("INVALID_INPUT"));
  }
  assert.equal(checkouts, 0);
}

async function assertTypedFailureMapping(publisher, consumer, request, page) {
  assert.deepEqual(
    await publisher.publishObserved({ ...request, grantId: randomUUID() }),
    typedFailure("FORBIDDEN"),
  );
  assert.deepEqual(
    await publisher.publishObserved({ ...request, expectedSequence: 3 }),
    typedFailure("CONFLICT"),
  );
  const missing = { ...request, subject: { kind: "SKU", externalSkuId: "typed-absent" } };
  assert.deepEqual(await publisher.publishObserved(missing), typedFailure("SOURCE_UNAVAILABLE"));
  assert.deepEqual(
    await publisher.publishObserved({ ...missing, configHash: wrongHash }),
    typedFailure("VERSION_MISMATCH"),
  );
  assert.deepEqual(
    await consumer.readPublishedPage({ ...page, publicationHash: wrongHash }),
    typedFailure("NOT_FOUND"),
  );
}

async function assertFacadeRpc(state) {
  const { createObservedPublisher } = await import(
    "../dist/src/observations/observed-publication.js"
  );
  const { request, bytes } = await stagePublication(state, "typed-facade", [109], {
    counts: [1, 1],
  });
  const publishing = new pg.Pool({ connectionString: loginUrl(state.url, publisherLogin) });
  const consuming = new pg.Pool({ connectionString: loginUrl(state.url, consumerLogin) });
  const publisher = createObservedPublisher({ pool: publishing, principalUserId: principal });
  const consumer = createObservedPublisher({ pool: consuming, principalUserId: principal });
  try {
    const certified = await publisher.publishObserved(request);
    assert.equal(certified.ok, true);
    const page = pageRequest(certified.value, state.current.consumerGrant, 0);
    const captured = await consumer.readPublishedPage(page);
    assert.equal(captured.ok, true);
    assert.deepEqual(captured.value.records, JSON.parse(bytes[0]));
    assert.deepEqual(
      captured.value.publication,
      JSON.parse(await publish(state.publisher, request)),
    );
    await assertTypedFailureMapping(publisher, consumer, request, page);
    assert.deepEqual(await publisher.publishObserved(request), certified);
    assert.deepEqual(await consumer.readPublishedPage(page), captured);
  } finally {
    await Promise.all([publishing.end(), consuming.end()]);
  }
}

function observeResultTransaction(result) {
  const events = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql, values) {
      if (values) {
        events.push("RPC");
        return { rows: [{ result }] };
      }
      const [operation] = sql.split(" ", 1);
      if (operation !== "SET") events.push(operation);
      return { rows: [] };
    },
    release(discard) {
      events.push(["release", discard]);
    },
  });
  const pool = {
    async connect() {
      events.push("checkout");
      return client;
    },
  };
  return { pool, events, client };
}

async function assertFacadeResponseRollback(state) {
  const { createObservedPublisher } = await import(
    "../dist/src/observations/observed-publication.js"
  );
  const { ObservedPublicationV1Schema } = await import("@shopmate/contracts");
  const { request } = await stagePublication(state, "typed-response", [110], { counts: [1, 1] });
  const publication = JSON.parse(await publish(state.publisher, request));
  const mismatched = {
    ...publication,
    binding: { ...publication.binding, workspaceId: "different-workspace" },
  };
  assert.equal(ObservedPublicationV1Schema.safeParse(mismatched).success, true);
  const oversized = JSON.stringify("界".repeat(400_000));
  assert.ok(oversized.length < 1024 * 1024);
  assert.ok(Buffer.byteLength(oversized, "utf8") > 1024 * 1024 + 16 * 1024 + 64);

  for (const [response, code] of [
    ["{", "SOURCE_UNAVAILABLE"],
    [JSON.stringify(mismatched), "SOURCE_UNAVAILABLE"],
    [oversized, "OVERFLOW"],
  ]) {
    const { pool, events, client } = observeResultTransaction(response);
    const adapter = createObservedPublisher({ pool, principalUserId: principal });
    assert.deepEqual(await adapter.publishObserved(request), typedFailure(code));
    assert.deepEqual(events, ["checkout", "BEGIN", "RPC", "ROLLBACK", ["release", false]]);
    assert.equal(client.listenerCount("error"), 0);
  }
}

function registerSealCases(state) {
  test("publisher seals multipage exact bytes with linked hashes and measured partial terminal coverage", () =>
    assertCertifiedPublication(state));
  test("measured empty requires its own terminal witness", () => assertExplicitEmpty(state));
  test("sealing rechecks persisted page metrics against its admitted source bytes", () =>
    assertRecheckedSource(state));
  test("direct publish rejects malformed, excessive, future or version-mismatched input", () =>
    assertPublicationInputs(state));
  test("publish requires a distinct live scoped grant with matching identity", () =>
    assertPublicationAuthority(state));
  test("read requires a live scoped grant and exact sealed page identity", () =>
    assertReadAuthority(state));
  test("publication ordinals reject gaps, forks and incomplete lineage while preserving temporal replay", () =>
    assertPublicationOrdinals(state));
  test("concurrent exact duplicate seals return one committed original publication", () =>
    assertDuplicatePublication(state));
  test("revocation committing before the grant lock denies a pending seal", () =>
    assertPublicationRevokedFirst(state));
  test("a sealed publication commits before revocation releases its conflicting grant lock", () =>
    assertPublicationCommitsFirst(state));
  test("expired publisher and consumer grants deny after the source-control wait", () =>
    assertPublicationExpiry(state));
  test("typed facade returns bounded input, version and overflow errors before checking out a connection", () =>
    assertStrictFacade(state));
  test("typed facade seals and reads through scoped transactions and bounds database failures", () =>
    assertFacadeRpc(state));
  test("typed facade rolls back malformed, mismatched and oversized database responses", () =>
    assertFacadeResponseRollback(state));
}

function registerRestrictedCases() {
  const state = { clients: [] };
  before(() => prepare(state));
  after(() => shutdown(state));
  test("fresh Prisma deploy excludes the private publication schema from drift", () =>
    schemaParity(state));
  test("no observed execution identity has raw source or certificate table access", () =>
    assertPrivate(state));
  test("source staging requires the exact current scoped attester grant, model and clock", () =>
    assertAuthority(state));
  test("source pages reject tampered payload hashes, duplicate keys, future facts and overflow", () =>
    assertInvalidPages(state));
  test("trusted source pages preserve exact bytes and seal only with contiguous ordered evidence", () =>
    assertStaging(state));
  test("a fact ID can occur only once across a manifest and a rejected page leaves its ordinal free", () =>
    assertManifestFactIdentity(state));
  test("the scoped source version rejects changes across cutoffs and permits exact reuse", () =>
    assertScopedVersionIdentity(state));
  test("a known source predecessor must match the fact ID and subject", () =>
    assertKnownSourcePredecessor(state));
  test("a later source predecessor must match its already staged projected child", () =>
    assertLaterSourcePredecessor(state));
  test("the scoped source branch admits only one root and successor for each fact position", () =>
    assertSourceBranchUniqueness(state));
  test("guard inserts require an existing immutable scope and matching connection subject", () =>
    assertGuardScopeLink(state));
  test("explicit terminal proof attests measured empty and every relation rejects mutation", () =>
    assertMeasuredEmpty(state));
  test("a scoped source grant expiring in the source-control wait denies staging", () =>
    assertExpiryWhileWaiting(state));
  test("revocation commits before source staging acquires its authority locks", () =>
    assertRevocationFirst(state));
  test("source staging commits before a revocation blocked on its grant lock", () =>
    assertStagingFirst(state));
  registerSealCases(state);
}

if (process.argv.includes("--restricted-observed-publication")) registerRestrictedCases();
