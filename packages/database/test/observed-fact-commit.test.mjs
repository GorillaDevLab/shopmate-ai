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
import { tenantEnvironment } from "../../../scripts/test-tenant-database.mjs";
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
const invalid = { code: "22023", message: "Invalid observed source input" };
const overflow = { code: "22003", message: "Observed source bound exceeded" };
const unavailable = { code: "OP001", message: "Observed source unavailable" };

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
    [
      context.scopeId,
      context.scope.organizationId,
      login,
      principal,
      capability,
      ["LISTING", "FROZEN_COST"],
    ],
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
  state.observer = await connect(state, state.url);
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
  registerLeaseProof(state);
  registerRaces(state);
  registerAppendProof(state);
  test("typed consumer uses the genuine restricted database operations", () =>
    assertTypedConsumer(state));
  test("typed consumer rolls back incorrect or excessive SQL responses", () =>
    assertAdapterResultSafety(state));
  test("atomic append keeps original fact bytes and distinct membership across ten retries", () =>
    assertAtomicLineage(state));
}

function assertPrismaParity(state) {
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

async function assertPrivateState(state) {
  const relation = "observed_commit.consumer_state";
  const catalog = await state.admin.query(
    "SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid=$1::regclass",
    [relation],
  );
  assert.deepEqual(catalog.rows, [{ relrowsecurity: true, relforcerowsecurity: true }]);
  for (const login of [consumer, secondConsumer, publisher, attester]) {
    const acl = await state.admin.query(
      `SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS table_access,
        has_any_column_privilege($1,$2,'SELECT,INSERT,UPDATE') AS column_access,
        has_function_privilege($1,'observed_commit.pin_page(uuid,integer)','EXECUTE') AS page_access,
        has_function_privilege($1,'observed_commit.acquire_lease(jsonb,text)','EXECUTE') AS lease_access`,
      [login, relation],
    );
    assert.deepEqual(acl.rows, [
      {
        table_access: false,
        column_access: false,
        page_access: false,
        lease_access: [consumer, secondConsumer].includes(login),
      },
    ]);
  }
  const login = await state.consumer.query("SELECT session_user::text AS login");
  assert.deepEqual(login.rows, [{ login: consumer }]);
  await assert.rejects(state.consumer.query("SELECT * FROM observed_commit.consumer_state"), {
    code: "42501",
  });
}

async function assertExactPin(state) {
  const source = await stageEmpty(state, "private-page-pin", clock);
  const query = "SELECT * FROM observed_commit.pin_page($1,$2)";
  const result = await state.admin.query(query, [source.id, 0]);
  assert.equal(result.rowCount, 1);
  const pin = result.rows[0];
  const metadata = JSON.parse(pin.metadata_bytes);
  assert.deepEqual(JSON.parse(pin.certificate_bytes), source.certificate);
  assert.deepEqual(pin.records_bytes, Buffer.from("[  ]"));
  assert.equal(pin.record_count, 0);
  assert.equal(metadata.pageId, "opp-" + source.certificate.chainHash);
  assert.deepEqual(metadata.terminalCoverage, { coverageBasisPoints: 10000 });
  await assert.rejects(state.admin.query(query, [source.id, 1]), missing);
  await assert.rejects(state.consumer.query(query, [source.id, 0]), { code: "42501" });
}

async function assertImmutableHistoryGuards(state) {
  const immutable = { code: "23514", constraint: "observed_history_immutable" };
  const originalRelations = [
    "source_manifests",
    "source_pages",
    "source_fact_ids",
    "source_fact_versions",
    "source_terminals",
    "certificates",
    "certificate_pages",
  ];
  const publicationTruncate =
    "TRUNCATE " + originalRelations.map((relation) => "observed_publication." + relation).join(",");
  for (const mutation of [publicationTruncate, "TRUNCATE observed_commit.consumer_state"]) {
    await state.admin.query("BEGIN");
    try {
      await assert.rejects(state.admin.query(mutation), immutable);
    } finally {
      await state.admin.query("ROLLBACK");
    }
  }
}

async function assertManifestIntegrity(state) {
  const sql = `INSERT INTO observed_commit.consumer_state
    (manifest_id,fence,lease_grant_id,lease_login,lease_principal,lease_until)
    VALUES ($1,1,$2,SESSION_USER,$3,clock_timestamp())`;
  await state.admin.query("BEGIN");
  try {
    await state.admin.query("SET LOCAL ROLE shopmate_observed_guard");
    await assert.rejects(state.admin.query(sql, [randomUUID(), state.current.grant, principal]), {
      code: "23503",
      constraint: "observed_consumer_state_certificate",
    });
  } finally {
    await state.admin.query("ROLLBACK");
  }
}

async function assertDirectBounds(state) {
  const source = await stageEmpty(state, "lease-input-bounds", clock);
  const request = leaseRequest(source, state.current.grant);
  for (const altered of [
    { fence: 1 },
    { expectedFence: 0 },
    { expectedFence: 1.5 },
    { expectedFence: "1" },
    { expectedFence: undefined },
    { publicationId: "" },
    { publicationHash: 1 },
    { terminalCoverage: { coverageBasisPoints: 10000 } },
  ]) {
    await assert.rejects(acquire(state.consumer, { ...request, ...altered }), invalid);
  }
  for (const altered of [
    { expectedFence: Number.MAX_SAFE_INTEGER + 1 },
    { publicationId: "x".repeat(8193) },
  ]) {
    await assert.rejects(acquire(state.consumer, { ...request, ...altered }), overflow);
  }
  assert.equal((await acquire(state.consumer, request)).fence, 1);
}

async function assertAvailability(state) {
  const rewind = "2026-01-04T00:00:00.000Z";
  const source = await stageEmpty(state, "lease-availability", window.periodEnd);
  const request = leaseRequest(source, state.current.grant);
  await setClock(state, state.current.scope, rewind);
  try {
    assert.equal(source.certificate.availableAt, clock);
    assert.ok(source.certificate.through < rewind);
    await assert.rejects(acquire(state.consumer, request), unavailable);
  } finally {
    await setClock(state, state.current.scope, clock);
  }
  assert.equal((await acquire(state.consumer, request)).fence, 1);
}

async function setGrantExpiry(state, grant, duration) {
  const result = await state.admin.query(
    `UPDATE public.observed_principal_grants SET "expiresAt"=clock_timestamp()+$2::interval
      WHERE "grantId"=$1 RETURNING "expiresAt"`,
    [grant, duration],
  );
  return result.rows[0].expiresAt;
}

async function assertGrantCap(state) {
  const source = await stageEmpty(state, "lease-grant-cap", clock);
  const request = leaseRequest(source, state.current.grant);
  const deadline = await setGrantExpiry(state, request.grantId, "8 seconds");
  try {
    const lease = await acquire(state.consumer, request);
    assert.equal(Date.parse(lease.expiresAt), deadline.getTime());
    const renewed = await acquire(state.consumer, { ...request, expectedFence: lease.fence });
    assert.equal(renewed.expiresAt, lease.expiresAt);
  } finally {
    await setGrantExpiry(state, request.grantId, "1 hour");
  }
}

function registerLeaseProof(state) {
  test("fresh Prisma deploy has no observed commit schema drift", () => assertPrismaParity(state));
  test("lease is consumer-only and its state and pinned pages remain private", () =>
    assertPrivateState(state));
  test("the private certified page seam yields exactly its sealed metadata and source bytes", () =>
    assertExactPin(state));
  test("immutable publication and consumer state retain their protective TRUNCATE errors", () =>
    assertImmutableHistoryGuards(state));
  test("consumer state cannot be created for a nonexistent certificate by the guard", () =>
    assertManifestIntegrity(state));
  test("direct lease requests reject malformed or excessive values before writing state", () =>
    assertDirectBounds(state));
  test("rewinding business time before certificate availability denies a lease despite its earlier cutoff", () =>
    assertAvailability(state));
  test("lease creation and renewal are bounded by the precise live grant expiry", () =>
    assertGrantCap(state));
}

async function leaseRows(state, manifest) {
  const result = await state.observer.query(
    "SELECT fence,lease_grant_id,next_page_index FROM observed_commit.consumer_state WHERE manifest_id=$1",
    [manifest],
  );
  return result.rows;
}

async function setGrantActive(state, grant, active) {
  return state.admin.query(
    'UPDATE public.observed_principal_grants SET active=$2 WHERE "grantId"=$1',
    [grant, active],
  );
}

async function assertBlocked(observer, contender, blocker) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const result = await observer.query("SELECT $2::integer=ANY(pg_blocking_pids($1)) AS waiting", [
      contender.processID,
      blocker.processID,
    ]);
    if (result.rows[0].waiting) return;
    await delay(10);
  }
  assert.fail("Expected conflicting PostgreSQL lock");
}

async function awaitDatabaseExpiry(observer, expiresAt) {
  await observer.query(
    "SELECT pg_sleep(GREATEST(0,extract(epoch FROM ($1::timestamptz-clock_timestamp())))::double precision+0.020)",
    [expiresAt],
  );
}

async function assertRevokedFirst(state) {
  const source = await stageEmpty(state, "lease-revoked-first", clock);
  const request = leaseRequest(source, state.current.grant);
  await state.admin.query("BEGIN");
  let pending;
  try {
    assert.equal((await setGrantActive(state, request.grantId, false)).rowCount, 1);
    pending = outcome(acquire(state.consumer, request));
    await assertBlocked(state.observer, state.consumer, state.admin);
    await state.admin.query("COMMIT");
    assert.equal((await pending).error?.code, denied.code);
    assert.deepEqual(await leaseRows(state, source.id), []);
  } finally {
    await state.admin.query("ROLLBACK");
    await pending;
    await setGrantActive(state, request.grantId, true);
  }
}

async function assertAcquiredFirst(state) {
  const source = await stageEmpty(state, "lease-acquired-first", clock);
  const request = leaseRequest(source, state.current.grant);
  await state.consumer.query("BEGIN ISOLATION LEVEL READ COMMITTED");
  let revocation;
  try {
    const lease = await acquire(state.consumer, request);
    revocation = outcome(setGrantActive(state, request.grantId, false));
    await assertBlocked(state.observer, state.admin, state.consumer);
    await state.consumer.query("COMMIT");
    assert.ifError((await revocation).error);
    assert.deepEqual(await leaseRows(state, source.id), [
      { fence: "1", lease_grant_id: request.grantId, next_page_index: 0 },
    ]);
    await assert.rejects(
      acquire(state.consumer, { ...request, expectedFence: lease.fence }),
      denied,
    );
  } finally {
    await state.consumer.query("ROLLBACK");
    await revocation;
    await setGrantActive(state, request.grantId, true);
  }
}

async function assertConcurrentAcquisition(state) {
  const source = await stageEmpty(state, "lease-contender", clock);
  const request = leaseRequest(source, state.current.grant);
  await state.consumer.query("BEGIN ISOLATION LEVEL READ COMMITTED");
  let contender;
  try {
    assert.equal((await acquire(state.consumer, request)).fence, 1);
    contender = outcome(
      acquire(state.otherConsumer, leaseRequest(source, state.current.otherGrant)),
    );
    await waitLock(state.observer, CONTROL, false, state.otherConsumer.processID);
    await state.consumer.query("COMMIT");
    assert.equal((await contender).error?.code, conflict.code);
    assert.deepEqual(await leaseRows(state, source.id), [
      { fence: "1", lease_grant_id: request.grantId, next_page_index: 0 },
    ]);
  } finally {
    await state.consumer.query("ROLLBACK");
    await contender;
  }
}

async function assertGrantExpiresWhileWaiting(state) {
  const source = await stageEmpty(state, "lease-grant-wait", clock);
  const request = leaseRequest(source, state.current.grant);
  await beginControl(state.control, state.current.scope.sessionId);
  let pending;
  try {
    const deadline = await setGrantExpiry(state, request.grantId, "2 seconds");
    pending = outcome(acquire(state.consumer, request));
    await waitLock(state.observer, CONTROL, false, state.consumer.processID);
    await awaitDatabaseExpiry(state.observer, deadline);
    await state.control.query("COMMIT");
    assert.equal((await pending).error?.code, denied.code);
    assert.deepEqual(await leaseRows(state, source.id), []);
  } finally {
    await state.control.query("ROLLBACK");
    await pending;
    await setGrantExpiry(state, request.grantId, "1 hour");
  }
}

async function assertRenewalExpiresWhileWaiting(state) {
  const source = await stageEmpty(state, "lease-renewal-wait", clock);
  const request = leaseRequest(source, state.current.grant);
  const original = await acquire(state.consumer, request);
  await state.admin.query("BEGIN");
  let pending;
  try {
    const shortened = await state.admin.query(
      `UPDATE observed_commit.consumer_state SET lease_until=clock_timestamp()+interval '2 seconds'
        WHERE manifest_id=$1 RETURNING lease_until`,
      [source.id],
    );
    pending = outcome(acquire(state.consumer, { ...request, expectedFence: original.fence }));
    await assertBlocked(state.observer, state.consumer, state.admin);
    await awaitDatabaseExpiry(state.observer, shortened.rows[0].lease_until);
    await state.admin.query("COMMIT");
    assert.equal((await pending).error?.code, conflict.code);
    const next = await acquire(state.otherConsumer, leaseRequest(source, state.current.otherGrant));
    assert.equal(next.fence, 2);
    assert.equal(next.nextPageIndex, 0);
    await assert.rejects(
      acquire(state.consumer, { ...request, expectedFence: original.fence }),
      conflict,
    );
  } finally {
    await state.admin.query("ROLLBACK");
    await pending;
  }
}

async function assertGenerationReset(state) {
  const context = await prepareScope(state, scopeFor("a2"));
  const source = await stageEmpty({ ...state, current: context }, "lease-reset", clock);
  const request = leaseRequest(source, context.grant);
  const lease = await acquire(state.consumer, request);
  await beginControl(state.control, context.scope.sessionId);
  let pending;
  try {
    const reset = await state.control.query(
      'UPDATE public."PlatformConnection" SET generation=generation+1 WHERE id=$1',
      [context.scope.connectionId],
    );
    assert.equal(reset.rowCount, 1);
    pending = outcome(acquire(state.consumer, { ...request, expectedFence: lease.fence }));
    await waitLock(state.observer, CONTROL, false, state.consumer.processID);
    await state.control.query("COMMIT");
    assert.equal((await pending).error?.code, denied.code);
    assert.deepEqual(await leaseRows(state, source.id), [
      { fence: "1", lease_grant_id: request.grantId, next_page_index: 0 },
    ]);
  } finally {
    await state.control.query("ROLLBACK");
    await pending;
  }
}

function registerRaces(state) {
  test("revocation holding the grant lock defeats pending lease admission", () =>
    assertRevokedFirst(state));
  test("lease commit holding the grant lock serializes before revocation", () =>
    assertAcquiredFirst(state));
  test("two genuine consumer logins serialize competing acquisition for one certificate", () =>
    assertConcurrentAcquisition(state));
  test("a grant expiring during source-control wait leaves no lease", () =>
    assertGrantExpiresWhileWaiting(state));
  test("lease expiry during a row lock wait defeats renewal and enables a higher fence", () =>
    assertRenewalExpiresWhileWaiting(state));
  test("generation reset holding source control denies renewal and retains prior consumer state", () =>
    assertGenerationReset(state));
}

async function stageFacts(state, request, pages) {
  const id = await stageManifest(state, request, pages.length);
  const { attesterGrant } = state.current;
  for (const [index, bytes] of pages.entries()) {
    await state.attester.query("SELECT observed_publication.stage_page($1,$2,$3,$4,$5)", [
      id,
      principal,
      attesterGrant,
      index,
      Buffer.from(bytes),
    ]);
  }
  const count = pages.reduce((sum, bytes) => sum + JSON.parse(bytes).length, 0);
  await state.attester.query("SELECT observed_publication.stage_terminal($1,$2,$3,$4,$5)", [
    id,
    principal,
    attesterGrant,
    count,
    count,
  ]);
  const published = await state.publisher.query(
    "SELECT observed_publication.publish($1,$2)::text AS result",
    [request, principal],
  );
  return { id, certificate: JSON.parse(published.rows[0].result) };
}

function financeFact(context, label, id, sequence, unitCostMinor, prior = null) {
  const generation = context.scope.generation;
  const payload = JSON.stringify(
    {
      externalSkuId: label,
      externalOrderId: "order/采购-" + id,
      externalLineId: "line/" + id,
      quantity: 1,
      frozenAt: window.periodEnd,
      skuCostVersion: "cost/" + sequence,
      unitCostMinor,
      basis: "CONFIRMED",
      currency: "CNY",
      reason: null,
    },
    null,
    2,
  );
  const envelope = {
    schemaVersion: 1,
    ledgerVersion: "observed-facts-v1",
    binding: context.binding,
    generation,
    domain: "FROZEN_COST",
    subject: { kind: "SKU", externalSkuId: label },
    factId: id,
    sequence,
    priorVersion: prior === null ? null : "observed-v1:g:" + generation + ":e:" + prior,
    sourceVersion: "observed-v1:g:" + generation + ":e:" + sequence,
    producerVersion: producer,
    modelVersion: model,
    occurredAt: window.periodEnd,
    observedAt: prior === null ? clock : later,
    payloadHash: createHash("sha256").update(payload).digest("hex"),
  };
  return JSON.stringify(envelope).slice(0, -1) + ', "payload": ' + payload + " }";
}

function decimalPageIndex({ pageIndex, ...request }) {
  return JSON.stringify(request).slice(0, -1) + ',"pageIndex":' + pageIndex + ".0}";
}

function financeRequest(context, label, through = clock, ordinal = 1) {
  return { ...publicationRequest(context, label, through, ordinal), domain: "FROZEN_COST" };
}

async function appendRequest(state, source, fence, pageIndex = 0) {
  const scope = leaseRequest(source, state.current.grant);
  delete scope.expectedFence;
  const result = await state.consumer.query(
    "SELECT observed_publication.read_page($1,$2) AS result",
    [{ ...scope, pageIndex }, principal],
  );
  const { publication, ...page } = JSON.parse(result.rows[0].result);
  return { ...scope, ...page, fence, through: publication.through };
}

async function append(client, request, actor = principal) {
  const result = await client.query("SELECT observed_commit.append_page($1,$2)::text AS result", [
    request,
    actor,
  ]);
  return JSON.parse(result.rows[0].result);
}

async function storedLineage(state, subject) {
  const result = await state.observer.query(
    'SELECT p."receiptId",f.sequence::integer, f."factBytes", o."receiptId" AS origin, o."recordedAt" AS "recordedAt" ' +
      'FROM public.observed_page_receipts AS p JOIN public.observed_receipt_members AS m USING ("receiptKey") ' +
      'JOIN public.observed_facts AS f USING ("factKey") ' +
      'JOIN public.observed_page_receipts AS o ON o."receiptKey"=f."originReceiptKey" ' +
      'WHERE p."subjectId"=$1 ORDER BY p."recordedAt",p."receiptId",m.ordinal',
    [subject],
  );
  return result.rows;
}

function assertStoredCosts(rows, { r1, r2, a1, b1, b2 }) {
  assert.equal(rows.length, 4);
  for (const [receipt, sequence, bytes] of [
    [r1, 1, a1],
    [r1, 2, b1],
    [r2, 1, a1],
    [r2, 3, b2],
  ]) {
    const row = rows.find(
      (item) => item.receiptId === receipt.receiptId && item.sequence === sequence,
    );
    assert.deepEqual(row?.factBytes, Buffer.from(bytes));
    assert.equal(row?.recordedAt.toISOString(), sequence === 3 ? r2.recordedAt : r1.recordedAt);
  }
}

async function assertAtomicLineage(state) {
  const label = "certified-cost-history";
  const a1 = financeFact(state.current, label, "A", 1, 100);
  const b1 = financeFact(state.current, label, "B", 2, 150);
  const b2 = financeFact(state.current, label, "B", 3, 155, 2);
  const p1 = await stageFacts(state, financeRequest(state.current, label), [
    "[" + a1 + "," + b1 + "]",
  ]);
  const first = await acquire(state.consumer, leaseRequest(p1, state.current.grant));
  const oldRequest = await appendRequest(state, p1, first.fence);
  const r1 = await append(state.consumer, oldRequest);
  await setClock(state, state.current.scope, later);
  try {
    const p2 = await stageFacts(state, financeRequest(state.current, label, later, 2), [
      "[" + a1 + "," + b2 + "]",
    ]);
    const second = await acquire(state.consumer, leaseRequest(p2, state.current.grant));
    const newRequest = await appendRequest(state, p2, second.fence);
    const r2 = await append(state.consumer, newRequest);
    assert.notEqual(r2.receiptId, r1.receiptId);
    assert.deepEqual(
      r1.factRefs.map((ref) => ref.originReceiptId),
      [r1.receiptId, r1.receiptId],
    );
    assert.deepEqual(
      r2.factRefs.map((ref) => ref.originReceiptId),
      [r1.receiptId, r2.receiptId],
    );
    for (let i = 0; i < 10; i++) assert.deepEqual(await append(state.consumer, newRequest), r2);
    assert.deepEqual(await append(state.consumer, oldRequest), r1);
    assertStoredCosts(await storedLineage(state, label), { r1, r2, a1, b1, b2 });
    assert.deepEqual(await ledgerCounts(state, label), { facts: 3, receipts: 2, members: 4 });
  } finally {
    await setClock(state, state.current.scope, clock);
  }
}

function typedFailure(code) {
  return { ok: false, error: { code } };
}

async function assertTypedRequestFailures(writer, request, leaseInput) {
  const unsafeFence = Number.MAX_SAFE_INTEGER + 1;
  for (const [patch, failure] of [
    [{ fence: 0 }, "INVALID_INPUT"],
    [{ fence: unsafeFence }, "OVERFLOW"],
    [{ fence: unsafeFence, extra: 1 }, "INVALID_INPUT"],
    [{ pageHash: "0".repeat(64) }, "CONFLICT"],
    [{ grantId: randomUUID() }, "FORBIDDEN"],
    [{ publicationHash: "0".repeat(64) }, "NOT_FOUND"],
  ]) {
    assert.deepEqual(
      await writer.appendObservedPage({ ...request, ...patch }),
      typedFailure(failure),
    );
  }
  assert.deepEqual(
    await writer.acquireObservedLease({ ...leaseInput, expectedFence: unsafeFence }),
    typedFailure("OVERFLOW"),
  );
}

async function assertTypedPageBound(createObservedConsumer, context, request) {
  const { AppendObservedPageV1Schema } = await import("@shopmate/contracts");
  const records = Array.from({ length: 201 }, (_, index) =>
    JSON.parse(financeFact(context, request.subject.externalSkuId, String(index), index + 1, 100)),
  );
  const page = { ...request, domain: "FROZEN_COST", records };
  assert.ok(
    AppendObservedPageV1Schema.safeParse({ ...page, records: records.slice(0, 200) }).success,
  );
  let checkouts = 0;
  const writer = createObservedConsumer({
    principalUserId: principal,
    pool: {
      async connect() {
        checkouts++;
        throw new Error("Invalid page must not acquire a connection");
      },
    },
  });
  assert.deepEqual(await writer.appendObservedPage(page), typedFailure("OVERFLOW"));
  assert.deepEqual(
    await writer.appendObservedPage({ ...page, extra: true }),
    typedFailure("INVALID_INPUT"),
  );
  assert.equal(checkouts, 0);
}

async function assertTypedConsumer(state) {
  const { createObservedConsumer } = await import("../dist/src/observations/observed-writer.js");
  const source = await stageEmpty(state, "typed-consumer", clock);
  const leaseInput = leaseRequest(source, state.current.grant);
  const pool = new pg.Pool({
    connectionString: requireIsolatedDatabaseUrl(loginUrl(state.url, consumer)),
  });
  const writer = createObservedConsumer({ pool, principalUserId: principal });
  try {
    const granted = await writer.acquireObservedLease(leaseInput);
    assert.equal(granted.ok, true);
    assert.equal(granted.value.fence, 1);
    const request = await appendRequest(state, source, granted.value.fence);
    await assertTypedPageBound(createObservedConsumer, state.current, request);
    await assertTypedRequestFailures(writer, request, leaseInput);
    const written = await writer.appendObservedPage(request);
    assert.equal(written.ok, true);
    assert.deepEqual(await writer.appendObservedPage(request), written);
    const renewed = await writer.acquireObservedLease({
      ...leaseInput,
      expectedFence: granted.value.fence,
    });
    assert.equal(renewed.ok, true);
    assert.equal(renewed.value.nextPageIndex, null);
    assert.equal(renewed.value.expectedCursor, null);
  } finally {
    await pool.end();
  }
}

function interceptResult(result) {
  const events = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql, values) {
      if (values) {
        assert.match(sql, /\(\$1::jsonb,\$2::text\)::text AS result$/u);
        assert.equal(values[1], principal);
        events.push("RPC");
        return { rows: [{ result }] };
      }
      const command = sql.split(" ", 1)[0];
      if (command !== "SET") events.push(command);
      return { rows: [] };
    },
    release(discard) {
      events.push(discard ? "DISCARD" : "RELEASE");
    },
  });
  return { events, pool: { connect: async () => client } };
}

async function assertAdapterResultSafety(state) {
  const { createObservedConsumer } = await import("../dist/src/observations/observed-writer.js");
  const source = await stageEmpty(state, "typed-result-safety", clock);
  const lease = await acquire(state.consumer, leaseRequest(source, state.current.grant));
  const request = await appendRequest(state, source, lease.fence);
  const received = await append(state.consumer, request);
  for (const [result, failure] of [
    ["x".repeat(16 * 1024 * 1024 + 1), "OVERFLOW"],
    [received, "SOURCE_UNAVAILABLE"],
    ["{ bad", "SOURCE_UNAVAILABLE"],
    [
      JSON.stringify({
        ...received,
        binding: { ...received.binding, externalStoreId: "mock/wrong" },
      }),
      "SOURCE_UNAVAILABLE",
    ],
    [JSON.stringify({ ...received, pageHash: "0".repeat(64) }), "SOURCE_UNAVAILABLE"],
  ]) {
    const { events, pool } = interceptResult(result);
    const writer = createObservedConsumer({ pool, principalUserId: principal });
    assert.deepEqual(await writer.appendObservedPage(request), typedFailure(failure));
    assert.deepEqual(events, ["BEGIN", "RPC", "ROLLBACK", "RELEASE"]);
  }
}

async function confirmedAppend(state, source, pageIndex = 0) {
  const lease = await acquire(state.consumer, leaseRequest(source, state.current.grant));
  return appendRequest(state, source, lease.fence, pageIndex);
}

async function ledgerCounts(state, subject) {
  const result = await state.observer.query(
    'SELECT (SELECT count(*)::int FROM public.observed_facts WHERE "subjectId"=$1) AS facts,' +
      ' (SELECT count(*)::int FROM public.observed_page_receipts WHERE "subjectId"=$1) AS receipts,' +
      ' (SELECT count(*)::int FROM public.observed_receipt_members WHERE "subjectId"=$1) AS members',
    [subject],
  );
  return result.rows[0];
}

async function assertUnchangedAppend(state, source) {
  assert.deepEqual(await ledgerCounts(state, source.certificate.subject.externalSkuId), {
    facts: 0,
    receipts: 0,
    members: 0,
  });
  assert.equal((await leaseRows(state, source.id))[0].next_page_index, 0);
}

async function assertMalformedPageAttempts(client, first) {
  const [fact] = first.records;
  const next = {
    ...fact,
    factId: "another-fact",
    sequence: fact.sequence + 1,
    sourceVersion: `observed-v1:g:${fact.generation}:e:${fact.sequence + 1}`,
  };
  for (const patch of [
    { fence: 0 },
    { pageIndex: 4096 },
    { pageIndex: 0.5 },
    { extra: null },
    { records: [null] },
    { records: [{ ...fact, oracle: false }] },
    { records: [{ ...fact, sequence: 10.5 }] },
    { records: [{ ...fact, payload: { ...fact.payload, quantity: "1" } }] },
    { records: [{ ...fact, payload: { ...fact.payload, oracle: false } }] },
    { records: [fact, fact] },
    { records: [next, fact] },
    { records: [{ ...fact, binding: { ...fact.binding, externalStoreId: "mock/other" } }] },
    { records: [{ ...fact, observedAt: later }] },
  ]) {
    await assert.rejects(append(client, { ...first, ...patch }), invalid);
  }
  await assert.rejects(append(client, { ...first, fence: Number.MAX_SAFE_INTEGER + 1 }), overflow);
  await assert.rejects(append(client, { ...first, records: Array(201).fill(null) }), overflow);
  await assert.rejects(append(client, { ...first, publicationHash: "1".repeat(64) }), missing);
}

async function assertInvalidPageAttempts(state, first, second, source) {
  for (const patch of [
    { binding: { ...first.binding, externalStoreId: "mock/foreign" } },
    { generation: 1 },
    { domain: "PRICE" },
    { grantId: state.current.publisherGrant },
  ]) {
    await assert.rejects(append(state.consumer, { ...first, ...patch }), denied);
  }
  await assert.rejects(append(state.consumer, first, "source-worker"), denied);
  await assert.rejects(
    append(state.otherConsumer, { ...first, grantId: state.current.otherGrant }),
    conflict,
  );
  await assert.rejects(append(state.consumer, second), conflict);
  for (const patch of [
    { fence: first.fence + 1 },
    { pageId: "incorrect" },
    { pageHash: "1".repeat(64) },
    { nextCursor: "another-cursor" },
    { through: later },
    { records: [] },
    { records: [{ ...first.records[0], occurredAt: window.periodStart }] },
  ]) {
    await assert.rejects(append(state.consumer, { ...first, ...patch }), conflict);
  }
  await assertMalformedPageAttempts(state.consumer, first);
  await assertUnchangedAppend(state, source);
}

async function assertCursorAndWitness(state) {
  const label = "certified-cost-cursor";
  const request = financeRequest(state.current, label);
  const pages = [10, 11].map(
    (sequence) => "[" + financeFact(state.current, label, "C" + sequence, sequence, 100) + "]",
  );
  const source = await stageFacts(state, request, pages);
  const first = await confirmedAppend(state, source);
  const second = await appendRequest(state, source, first.fence, 1);
  await assertInvalidPageAttempts(state, first, second, source);
  const r1 = await append(state.consumer, decimalPageIndex(first));
  const renewed = await acquire(
    state.consumer,
    leaseRequest(source, state.current.grant, first.fence),
  );
  assert.equal(renewed.nextPageIndex, 1);
  assert.equal(renewed.expectedCursor, first.nextCursor);
  for (const patch of [
    { expectedCursor: "wrong-cursor" },
    { priorPageHash: "0".repeat(64) },
    { terminalCoverage: { coverageBasisPoints: 9900 } },
  ]) {
    await assert.rejects(append(state.consumer, { ...second, ...patch }), conflict);
  }
  assert.equal((await leaseRows(state, source.id))[0].next_page_index, 1);
  const r2 = await append(state.consumer, second);
  assert.equal(r2.priorPageHash, r1.pageHash);
  assert.equal(r2.expectedCursor, r1.nextCursor);
  assert.deepEqual(r2.terminalCoverage, { coverageBasisPoints: 10000 });
  assert.deepEqual(await append(state.consumer, first), r1);
  assert.deepEqual(await append(state.consumer, second), r2);
  assert.equal((await leaseRows(state, source.id))[0].next_page_index, 2);
  assert.deepEqual(await ledgerCounts(state, label), { facts: 2, receipts: 2, members: 2 });
}

async function assertExplicitRollback(state, source, request) {
  await state.consumer.query("BEGIN ISOLATION LEVEL READ COMMITTED");
  try {
    const receipt = await append(state.consumer, request);
    assert.equal(receipt.factRefs.length, 1);
    await assert.rejects(state.consumer.query("SELECT 1/0"), { code: "22012" });
  } finally {
    await state.consumer.query("ROLLBACK");
  }
  await assertUnchangedAppend(state, source);
}

async function assertCommitRejected(state, source, request) {
  await state.consumer.query("BEGIN ISOLATION LEVEL READ COMMITTED");
  try {
    const receipt = await append(state.consumer, request);
    assert.equal(receipt.factRefs.length, 1);
    await assert.rejects(state.consumer.query("COMMIT"), {
      code: "23514",
      message: "Injected test commit failure",
    });
  } finally {
    await state.consumer.query("ROLLBACK");
  }
  await assertUnchangedAppend(state, source);
}

async function assertDeferredRollback(state) {
  const label = "certified-cost-rollback";
  const fact = financeFact(state.current, label, "D", 20, 135);
  const source = await stageFacts(state, financeRequest(state.current, label), ["[" + fact + "]"]);
  const request = await confirmedAppend(state, source);
  await assertExplicitRollback(state, source, request);
  const { createObservedConsumer } = await import("../dist/src/observations/observed-writer.js");
  const pool = new pg.Pool({
    connectionString: requireIsolatedDatabaseUrl(loginUrl(state.url, consumer)),
  });
  const writer = createObservedConsumer({ pool, principalUserId: principal });
  try {
    await withDeferredCommitFailure(state, async () => {
      await assertCommitRejected(state, source, request);
      const attempted = await writer.appendObservedPage(request);
      assert.deepEqual(attempted, typedFailure("SOURCE_UNAVAILABLE"));
      await assertUnchangedAppend(state, source);
    });
    const success = await writer.appendObservedPage(request);
    assert.equal(success.ok, true);
    assert.deepEqual(await ledgerCounts(state, label), { facts: 1, receipts: 1, members: 1 });
    assert.equal((await leaseRows(state, source.id))[0].next_page_index, 1);
  } finally {
    await pool.end();
  }
}

async function withDeferredCommitFailure(state, run) {
  await state.admin.query(
    "CREATE FUNCTION observed_commit.fail_test_commit() RETURNS TRIGGER LANGUAGE plpgsql " +
      "AS $failure$ BEGIN RAISE EXCEPTION 'Injected test commit failure' USING ERRCODE='23514'; END $failure$",
  );
  try {
    await state.admin.query(
      "CREATE CONSTRAINT TRIGGER fail_test_commit AFTER INSERT ON public.observed_receipt_members " +
        "DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.\"subjectId\"='certified-cost-rollback') " +
        "EXECUTE FUNCTION observed_commit.fail_test_commit()",
    );
    await run();
  } finally {
    await state.admin.query(
      "DROP TRIGGER IF EXISTS fail_test_commit ON public.observed_receipt_members",
    );
    await state.admin.query("DROP FUNCTION observed_commit.fail_test_commit()");
  }
}

async function assertAppendRevokedFirst(state) {
  const source = await stageEmpty(state, "append-revoked-first", clock);
  const request = await confirmedAppend(state, source);
  await state.admin.query("BEGIN");
  let pending;
  try {
    await setGrantActive(state, request.grantId, false);
    pending = outcome(append(state.consumer, request));
    await assertBlocked(state.observer, state.consumer, state.admin);
    await state.admin.query("COMMIT");
    assert.equal((await pending).error?.code, denied.code);
    await assertUnchangedAppend(state, source);
  } finally {
    await state.admin.query("ROLLBACK");
    await pending;
    await setGrantActive(state, request.grantId, true);
  }
}

async function assertAppendCommitsFirst(state) {
  const label = "append-committed-first";
  const source = await stageEmpty(state, label, clock);
  const request = await confirmedAppend(state, source);
  await state.consumer.query("BEGIN ISOLATION LEVEL READ COMMITTED");
  let pending;
  try {
    const receipt = await append(state.consumer, request);
    pending = outcome(setGrantActive(state, request.grantId, false));
    await assertBlocked(state.observer, state.admin, state.consumer);
    await state.consumer.query("COMMIT");
    assert.ifError((await pending).error);
    assert.deepEqual(await ledgerCounts(state, label), { facts: 0, receipts: 1, members: 0 });
    assert.equal((await leaseRows(state, source.id))[0].next_page_index, 1);
    await assert.rejects(append(state.consumer, request), denied);
    await setGrantActive(state, request.grantId, true);
    assert.deepEqual(await append(state.consumer, request), receipt);
  } finally {
    await state.consumer.query("ROLLBACK");
    await pending;
    await setGrantActive(state, request.grantId, true);
  }
}

async function assertAppendLeaseExpiry(state) {
  const source = await stageEmpty(state, "append-expired-fence", clock);
  const request = await confirmedAppend(state, source);
  await state.admin.query("BEGIN");
  let pending;
  try {
    const shortened = await state.admin.query(
      "UPDATE observed_commit.consumer_state SET lease_until=clock_timestamp()+interval '2 seconds' " +
        "WHERE manifest_id=$1 RETURNING lease_until",
      [source.id],
    );
    pending = outcome(append(state.consumer, request));
    await assertBlocked(state.observer, state.consumer, state.admin);
    await awaitDatabaseExpiry(state.observer, shortened.rows[0].lease_until);
    await state.admin.query("COMMIT");
    assert.equal((await pending).error?.code, conflict.code);
    await assertUnchangedAppend(state, source);
    const replacement = await acquire(
      state.otherConsumer,
      leaseRequest(source, state.current.otherGrant),
    );
    assert.equal(replacement.fence, request.fence + 1);
    await assert.rejects(append(state.consumer, request), conflict);
    const committed = await append(state.otherConsumer, {
      ...request,
      grantId: state.current.otherGrant,
      fence: replacement.fence,
    });
    assert.deepEqual(committed.terminalCoverage, { coverageBasisPoints: 10000 });
  } finally {
    await state.admin.query("ROLLBACK");
    await pending;
  }
}

async function assertAppendReset(state) {
  const current = await prepareScope(state, scopeFor("b"));
  const scope = { ...state, current };
  const source = await stageEmpty(scope, "certified-append-reset", clock);
  const request = await confirmedAppend(scope, source);
  await beginControl(state.control, current.scope.sessionId);
  let pending;
  try {
    const reset = await state.control.query(
      'UPDATE public."PlatformConnection" SET generation=generation+1 WHERE id=$1',
      [current.scope.connectionId],
    );
    assert.equal(reset.rowCount, 1);
    pending = outcome(append(state.consumer, request));
    await waitLock(state.observer, CONTROL, false, state.consumer.processID);
    await state.control.query("COMMIT");
    assert.equal((await pending).error?.code, denied.code);
    await assertUnchangedAppend(state, source);
  } finally {
    await state.control.query("ROLLBACK");
    await pending;
  }
}

async function assertAppendPrivileges(state) {
  const source = await stageEmpty(state, "append-privileges", clock);
  const request = await confirmedAppend(state, source);
  for (const client of [state.attester, state.publisher])
    await assert.rejects(append(client, request), { code: "42501" });
  for (const relation of ["observed_page_receipts", "observed_facts", "observed_receipt_members"]) {
    const access = await state.consumer.query(
      "SELECT has_table_privilege($1,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS table_access," +
        " has_any_column_privilege($1,'SELECT,INSERT,UPDATE') AS column_access," +
        " relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid=$1::regclass",
      ["public." + relation],
    );
    assert.deepEqual(access.rows, [
      {
        table_access: false,
        column_access: false,
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
    ]);
  }
  await assertUnchangedAppend(state, source);
}

async function assertAppendGrantExpiry(state) {
  const source = await stageEmpty(state, "append-expired-grant", clock);
  const request = await confirmedAppend(state, source);
  await beginControl(state.control, state.current.scope.sessionId);
  let pending;
  try {
    const deadline = await setGrantExpiry(state, request.grantId, "2 seconds");
    pending = outcome(append(state.consumer, request));
    await waitLock(state.observer, CONTROL, false, state.consumer.processID);
    await awaitDatabaseExpiry(state.observer, deadline);
    await state.control.query("COMMIT");
    assert.equal((await pending).error?.code, denied.code);
    await assertUnchangedAppend(state, source);
  } finally {
    await state.control.query("ROLLBACK");
    await pending;
    await setGrantExpiry(state, request.grantId, "1 hour");
  }
}

async function assertAppendAvailability(state) {
  const source = await stageEmpty(state, "append-availability", window.periodEnd);
  const request = await confirmedAppend(state, source);
  await setClock(state, state.current.scope, "2026-01-04T00:00:00.000Z");
  try {
    await assert.rejects(append(state.consumer, request), unavailable);
    await assertUnchangedAppend(state, source);
  } finally {
    await setClock(state, state.current.scope, clock);
  }
  const receipt = await append(state.consumer, request);
  assert.equal(receipt.through, window.periodEnd);
  assert.deepEqual(receipt.terminalCoverage, { coverageBasisPoints: 10000 });
}

async function assertMissingPredecessorIsAtomic(state) {
  const label = "certified-cost-missing-prior";
  const old = financeFact(state.current, label, "E", 30, 100);
  const unchanged = financeFact(state.current, label, "F", 31, 110);
  const correction = financeFact(state.current, label, "E", 32, 150, 30);
  const p1 = await stageFacts(state, financeRequest(state.current, label), [
    "[" + old + "," + unchanged + "]",
  ]);
  await setClock(state, state.current.scope, later);
  try {
    const p2 = await stageFacts(state, financeRequest(state.current, label, later, 2), [
      "[" + unchanged + "," + correction + "]",
    ]);
    const request = await confirmedAppend(state, p2);
    await assert.rejects(append(state.consumer, request), conflict);
    await assertUnchangedAppend(state, p2);
    const original = await append(state.consumer, await confirmedAppend(state, p1));
    const retried = await append(state.consumer, request);
    assert.equal(retried.factRefs[0].originReceiptId, original.receiptId);
    assert.equal(retried.factRefs[1].originReceiptId, retried.receiptId);
    assert.deepEqual(await ledgerCounts(state, label), { facts: 3, receipts: 2, members: 4 });
  } finally {
    await setClock(state, state.current.scope, clock);
  }
}

function registerAppendProof(state) {
  test("append rechecks a grant expiring during the source-control wait", () =>
    assertAppendGrantExpiry(state));
  test("append checks certificate availability against the current business clock", () =>
    assertAppendAvailability(state));
  test("missing predecessor rolls back earlier new facts and the receipt before retry", () =>
    assertMissingPredecessorIsAtomic(state));
  test("append requires the certified complete witness and an exact moving cursor", () =>
    assertCursorAndWitness(state));
  test("a failed transaction or deferred checkout commit leaves no append effects", () =>
    assertDeferredRollback(state));
  test("revocation holding the grant lock defeats pending append without residue", () =>
    assertAppendRevokedFirst(state));
  test("append holding the grant lock serializes before revocation and denies revoked replays", () =>
    assertAppendCommitsFirst(state));
  test("lease expiry during append lock wait leaves no effects and fences a replacement owner", () =>
    assertAppendLeaseExpiry(state));
  test("generation reset holding source control defeats a pending certified append", () =>
    assertAppendReset(state));
  test("restricted append is consumer-only and raw graph storage stays inaccessible", () =>
    assertAppendPrivileges(state));
}

if (process.argv.includes("--restricted-observed-commit")) registerRestricted();
