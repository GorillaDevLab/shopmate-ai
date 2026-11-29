import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import process from "node:process";
import { after, before, test } from "node:test";
import { fileURLToPath, URL } from "node:url";
import pg from "pg";
import { tenantEnvironment } from "../../../scripts/test-tenant-database.mjs";
import { isolatedPostgres, requireIsolatedDatabaseUrl } from "./helpers/isolated-postgres.mjs";
import {
  configFor,
  hashConfig,
  loginUrl,
  scopeFor,
  sourceFixtures,
} from "./helpers/mock-platform-fixture.mjs";
import { grantControl, operatorControl } from "./helpers/mock-source-control-fixture.mjs";
import { scopeValues, sourceTransaction } from "./helpers/mock-source-lease-fixture.mjs";

const databaseRoot = new URL("../", import.meta.url);
const migrationRoot = new URL("prisma/migrations/", databaseRoot);
const database = "shopmate_tenant_test_observedcommit";
const principal = "source-human";
const attester = "observed_commit_attester_login";
const publisher = "observed_commit_publisher_login";
const consumer = "observed_commit_consumer_login";
const secondConsumer = "observed_commit_other_consumer_login";
const control = "observed_commit_control_login";
const model = "mock-business-observed-v1";
const producer = "causal-listing-v1";
const version = "mock-source-v3";
const clock = "2026-01-05T00:00:00.000Z";
const later = "2026-01-06T00:00:00.000Z";
const window = {
  periodStart: "2026-01-01T00:00:00.000Z",
  periodEnd: "2026-01-03T00:00:00.000Z",
  timezone: "Asia/Shanghai",
  currency: "CNY",
};
const denied = { code: "42501", message: "Observed scope access denied" };
const conflict = { code: "OP002", message: "Observed source conflict" };
const missing = { code: "OP004", message: "Observed publication not found" };

test("observed fact commit adds one SQL-only private schema", async () => {
  const names = await readdir(migrationRoot);
  const matches = names.filter((name) => /^\d{14}_observed_fact_commit$/u.test(name));
  assert.equal(matches.length, 1);
  const migration = await readFile(new URL(matches[0] + "/migration.sql", migrationRoot), "utf8");
  assert.match(migration, /CREATE SCHEMA observed_commit;/u);
  const schema = await readFile(new URL("prisma/schema.prisma", databaseRoot), "utf8");
  assert.doesNotMatch(schema, /@@schema\("observed_commit"\)/u);
});

async function connect(state, url) {
  const client = new pg.Client({ connectionString: requireIsolatedDatabaseUrl(url) });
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
      env: tenantEnvironment(process.env, url),
      encoding: "utf8",
      windowsHide: true,
      stdio: "pipe",
    },
  );
}

async function createLogins(admin) {
  for (const [login, capability] of [
    [attester, "shopmate_observed_source_attester"],
    [publisher, "shopmate_observed_publisher"],
    [consumer, "shopmate_observed_consumer"],
    [secondConsumer, "shopmate_observed_consumer"],
  ]) {
    if (!(await admin.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [login])).rowCount) {
      await admin.query("CREATE ROLE " + login + " LOGIN NOSUPERUSER NOBYPASSRLS");
    }
    await admin.query("GRANT " + capability + " TO " + login);
  }
  await grantControl(admin, control);
}

async function authorize(state, context, login, capability) {
  const result = await state.admin.query(
    `INSERT INTO public.observed_principal_grants ("scopeId","organizationId","databaseRole","principalUserId",capability,"allowedDomains","expiresAt")
      VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '1 hour') RETURNING "grantId"`,
    [context.scopeId, context.scope.organizationId, login, principal, capability, ["LISTING"]],
  );
  return result.rows[0].grantId;
}

async function setClock(state, scope, now) {
  const changed = await operatorControl(
    state.control,
    'UPDATE demo."DemoCommerceSession" SET "clockNow"=$2,"clockRevision"="clockRevision"+1,revision=revision+1 WHERE id=$1',
    [scope.sessionId, now],
    scope,
  );
  assert.equal(changed.rowCount, 1);
}

async function admitRuntime(state, scope) {
  const config = { modelVersion: model, ...configFor(scope), scenarioPlan: null };
  const hash = hashConfig(config);
  const updated = await operatorControl(
    state.control,
    'UPDATE demo."DemoCommerceSession" SET config=$2,"configHash"=$3,"generatorVersion"=$4,"clockNow"=$5,"clockRevision"=1,revision=revision+1 WHERE id=$1',
    [scope.sessionId, config, hash, version, clock],
    scope,
  );
  assert.equal(updated.rowCount, 1);
  const inserted = await sourceTransaction(
    state.worker,
    scope,
    "CLAIM",
    () =>
      state.worker.query(
        `INSERT INTO mock_platform."Runtime" ("sessionId",generation,"organizationId","workspaceId","storeId","connectionId","externalStoreId","sourceConfig","configHash","generatorVersion","runtimeVersion","openingAt","baselineEnd")
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'mock-runtime-v2',$11::timestamp,$12::timestamp)`,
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
  return { binding: config.binding, hash };
}

async function prepareScope(state, scope) {
  const { binding, hash } = await admitRuntime(state, scope);
  const inserted = await state.admin.query(
    `INSERT INTO public.observed_scopes ("organizationId","workspaceId","storeId","connectionId","externalStoreId",generation)
      VALUES ($1,$2,$3,$4,$5,$6) RETURNING "scopeId"`,
    [...Object.values(binding), scope.generation],
  );
  const context = { scope, binding, hash, scopeId: inserted.rows[0].scopeId };
  context.attesterGrant = await authorize(state, context, attester, "ATTEST_SOURCE");
  context.publisherGrant = await authorize(state, context, publisher, "PUBLISH");
  context.grant = await authorize(state, context, consumer, "CONSUME");
  context.otherGrant = await authorize(state, context, secondConsumer, "CONSUME");
  return context;
}

async function prepare(state) {
  state.server = await isolatedPostgres();
  state.owner = await connect(state, state.server.url);
  await state.owner.query('CREATE DATABASE "shopmate_tenant_test_observedcommit"');
  state.created = true;
  const url = new URL(state.server.url);
  url.pathname = "/" + database;
  state.url = url.toString();
  prisma(state.url, ["migrate", "deploy"]);
  state.admin = await connect(state, state.url);
  await sourceFixtures(state.admin);
  await createLogins(state.admin);
  state.control = await connect(state, loginUrl(state.url, control));
  state.worker = await connect(state, loginUrl(state.url, "source_worker_login"));
  state.attester = await connect(state, loginUrl(state.url, attester));
  state.publisher = await connect(state, loginUrl(state.url, publisher));
  state.consumer = await connect(state, loginUrl(state.url, consumer));
  state.otherConsumer = await connect(state, loginUrl(state.url, secondConsumer));
  state.current = await prepareScope(state, scopeFor());
}

async function shutdown(state) {
  const closures = await Promise.allSettled(
    state.clients.filter((client) => client !== state.owner).map((client) => client.end()),
  );
  try {
    if (state.created)
      await state.owner.query('DROP DATABASE "shopmate_tenant_test_observedcommit"');
  } finally {
    await state.owner?.end();
    await state.server?.stop();
  }
  for (const closure of closures) if (closure.status === "rejected") throw closure.reason;
}

async function stageManifest(state, request, pages) {
  const { binding, generation, domain, subject, through, configHash } = request;
  const result = await state.attester.query(
    "SELECT observed_publication.stage_manifest($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) AS id",
    [
      binding,
      generation,
      principal,
      state.current.attesterGrant,
      domain,
      subject.kind,
      subject.externalSkuId,
      window.periodStart,
      window.periodEnd,
      through,
      model,
      configHash,
      producer,
      pages,
    ],
  );
  return result.rows[0].id;
}

function publicationRequest(context, label, through, expectedSequence = 1) {
  return {
    binding: context.binding,
    generation: context.scope.generation,
    domain: "LISTING",
    subject: { kind: "SKU", externalSkuId: label },
    window,
    grantId: context.publisherGrant,
    modelVersion: model,
    configHash: context.hash,
    through,
    expectedSequence,
  };
}

async function stageEmpty(state, label, through, expectedSequence) {
  const request = publicationRequest(state.current, label, through, expectedSequence);
  const id = await stageManifest(state, request, 1);
  const { attesterGrant } = state.current;
  await state.attester.query("SELECT observed_publication.stage_page($1,$2,$3,$4,$5)", [
    id,
    principal,
    attesterGrant,
    0,
    Buffer.from("[  ]"),
  ]);
  await state.attester.query("SELECT observed_publication.stage_terminal($1,$2,$3,$4,$5)", [
    id,
    principal,
    attesterGrant,
    0,
    0,
  ]);
  const published = await state.publisher.query(
    "SELECT observed_publication.publish($1,$2) AS result",
    [request, principal],
  );
  return { id, certificate: JSON.parse(published.rows[0].result) };
}

function leaseRequest({ certificate }, grantId, expectedFence = null) {
  const { binding, generation, domain, subject, window, publicationId, publicationHash } =
    certificate;
  return {
    binding,
    generation,
    domain,
    subject,
    window,
    publicationId,
    publicationHash,
    grantId,
    expectedFence,
  };
}

async function acquire(client, request, actor = principal) {
  const result = await client.query("SELECT observed_commit.acquire_lease($1,$2) AS result", [
    request,
    actor,
  ]);
  return result.rows[0].result;
}

async function assertLeaseLifecycle(state) {
  const source = await stageEmpty(state, "lease-lifecycle", clock);
  const request = leaseRequest(source, state.current.grant);
  const first = await acquire(state.consumer, request);
  const { expiresAt, ...lease } = first;
  assert.deepEqual(lease, { fence: 1, nextPageIndex: 0, expectedCursor: null });
  assert.match(expiresAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);
  assert.ok(Date.parse(expiresAt) > Date.parse(source.certificate.availableAt));
  await assert.rejects(acquire(state.consumer, request), conflict);
  await assert.rejects(acquire(state.consumer, { ...request, expectedFence: 2 }), conflict);
  const other = leaseRequest(source, state.current.otherGrant, 1);
  await assert.rejects(acquire(state.otherConsumer, other), conflict);
  const renewed = await acquire(state.consumer, { ...request, expectedFence: 1 });
  assert.deepEqual({ ...renewed, expiresAt }, first);
  assert.ok(Date.parse(renewed.expiresAt) >= Date.parse(expiresAt));
}

async function assertLeaseAuthority(state) {
  const source = await stageEmpty(state, "lease-authority", clock);
  const request = leaseRequest(source, state.current.grant);
  for (const overrides of [
    { grantId: state.current.otherGrant },
    { grantId: state.current.publisherGrant },
    { generation: 1 },
    { binding: { ...request.binding, externalStoreId: "mock/foreign" } },
    { domain: "PRICE" },
  ]) {
    await assert.rejects(acquire(state.consumer, { ...request, ...overrides }), denied);
  }
  await assert.rejects(acquire(state.consumer, request, "source-worker"), denied);
  await assert.rejects(acquire(state.publisher, request), { code: "42501" });
  await assert.rejects(acquire(state.attester, request), { code: "42501" });
  await assert.rejects(
    acquire(state.consumer, { ...request, subject: { kind: "SKU", externalSkuId: "another-sku" } }),
    missing,
  );
  await assert.rejects(
    acquire(state.consumer, { ...request, publicationHash: "0".repeat(64) }),
    missing,
  );
  assert.equal((await acquire(state.consumer, request)).fence, 1);
}

async function assertHistoricalLease(state) {
  const old = await stageEmpty(state, "lease-history", clock);
  await setClock(state, state.current.scope, later);
  try {
    const current = await stageEmpty(state, "lease-history", later, 2);
    const currentRequest = leaseRequest(current, state.current.grant);
    assert.equal((await acquire(state.consumer, currentRequest)).fence, 1);
    const earlierLease = await acquire(state.consumer, leaseRequest(old, state.current.grant));
    assert.equal(earlierLease.fence, 1);
    const rows = await state.admin.query(
      `SELECT c.publication_sequence::integer AS ordinal,c.certificate_bytes
        FROM observed_commit.consumer_state AS s JOIN observed_publication.certificates AS c USING (manifest_id)
        WHERE s.manifest_id=ANY($1::uuid[]) ORDER BY c.publication_sequence`,
      [[old.id, current.id]],
    );
    assert.deepEqual(
      rows.rows.map((r) => r.ordinal),
      [1, 2],
    );
    assert.deepEqual(
      rows.rows.map((r) => JSON.parse(r.certificate_bytes)),
      [old.certificate, current.certificate],
    );
  } finally {
    await setClock(state, state.current.scope, clock);
  }
}

function registerRestricted() {
  const state = { clients: [] };
  before(() => prepare(state));
  after(() => shutdown(state));
  test("a genuine consumer acquires and renews its exclusive server-owned fence", () =>
    assertLeaseLifecycle(state));
  test("lease admission requires an exact live consumer grant and matching certificate", () =>
    assertLeaseAuthority(state));
  test("a current consumer may acquire an older immutable publication independently", () =>
    assertHistoricalLease(state));
}

if (process.argv.includes("--restricted-observed-commit")) registerRestricted();
