import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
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

  const other = await stageManifest(state.attester, context, {
    start: "2026-01-01T10:00:00.000Z",
    through: windowEnd,
    pages: 1,
  });
  await stagePage(state.attester, context, other, 0, first);
  assert.equal(await stageTerminal(state.attester, context, other, 1, 1), 10000);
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

async function waitForRevocation(state) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const result = await state.owner.query("SELECT pg_blocking_pids($1) AS blockers", [
      state.admin.processID,
    ]);
    if (result.rows[0].blockers.includes(state.attester.processID)) return;
    await delay(20);
  }
  assert.fail("expected the staged source write to hold the grant lock");
}

async function assertStagingFirst(state) {
  const context = state.current;
  const request = { subject: "staged-first-sku" };
  let revocation;
  await state.attester.query("BEGIN");
  try {
    const manifest = await stageManifest(state.attester, context, request);
    revocation = outcome(setGrantActive(state, false));
    await waitForRevocation(state);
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
}

if (process.argv.includes("--restricted-observed-publication")) registerRestrictedCases();
