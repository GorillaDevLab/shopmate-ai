import { Buffer } from "node:buffer";
import { isDeepStrictEqual } from "node:util";
import {
  AppendObservedPageV1Schema,
  CursorSchema,
  ObservedPublicationReadV1Schema,
  ObservedReceiptV1Schema,
  TenantIdSchema,
  type AppendObservedPageV1,
  type ObservedConsumerPort,
  type ObservedErrorCode,
  type ObservedPublicationReadV1,
  type ObservedReceiptV1,
  type ObservedResult,
} from "@shopmate/contracts";
import type { Pool, PoolClient } from "pg";

const maxBytes = 16 * 1024 * 1024;
const maxPageRecords = 200;
const appendSql = "SELECT observed_commit.append_page($1::jsonb,$2::text)::text AS result";
const leaseSql = "SELECT observed_commit.acquire_lease($1::jsonb,$2::text)::text AS result";

export interface ObservedConsumerOptions {
  readonly pool: Pick<Pool, "connect">;
  /** The authenticated service principal for the restricted consumer pool. */
  readonly principalUserId: string;
}

export type ObservedLeaseRequest = Readonly<
  Omit<ObservedPublicationReadV1, "pageIndex"> & { expectedFence: number | null }
>;

export interface ObservedConsumerLease {
  readonly fence: number;
  readonly expiresAt: string;
  readonly nextPageIndex: number | null;
  readonly expectedCursor: string | null;
}

export interface ObservedConsumer extends ObservedConsumerPort {
  /** A null fence acquires an absent or expired lease. A confirmed live fence renews it. */
  readonly acquireObservedLease: (
    request: ObservedLeaseRequest,
  ) => Promise<ObservedResult<ObservedConsumerLease>>;
}

type Failure = Extract<ObservedResult<never>, { ok: false }>;
type Operation<I, O> = Readonly<{
  sql: typeof appendSql | typeof leaseSql;
  request(value: unknown): ObservedResult<I>;
  response(value: unknown, request: I): O | undefined;
}>;

function failed(code: ObservedErrorCode): Failure {
  return { ok: false, error: { code } };
}

function succeeded<T>(value: T): ObservedResult<T> {
  return { ok: true, value };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function readAppendRequest(value: unknown): ObservedResult<AppendObservedPageV1> {
  if (!isRecord(value) || !positiveInteger(value.fence)) return failed("INVALID_INPUT");
  const unsafeFence = !Number.isSafeInteger(value.fence);
  const oversizedPage = Array.isArray(value.records) && value.records.length > maxPageRecords;
  const overflow = unsafeFence || oversizedPage;
  // Keep strict envelope validation without walking a page that exceeds the wire limit.
  const candidate = overflow
    ? {
        ...value,
        fence: unsafeFence ? 1 : value.fence,
        records: oversizedPage ? [] : value.records,
      }
    : value;
  const parsed = AppendObservedPageV1Schema.safeParse(candidate);
  if (!parsed.success) return failed("INVALID_INPUT");
  return overflow ? failed("OVERFLOW") : succeeded(parsed.data);
}

function readLeaseRequest(value: unknown): ObservedResult<ObservedLeaseRequest> {
  if (!isRecord(value) || "pageIndex" in value) return failed("INVALID_INPUT");
  const { expectedFence, ...partition } = value;
  if (expectedFence !== null && !positiveInteger(expectedFence)) return failed("INVALID_INPUT");
  const parsed = ObservedPublicationReadV1Schema.safeParse({ ...partition, pageIndex: 0 });
  if (!parsed.success) return failed("INVALID_INPUT");
  if (expectedFence !== null && !Number.isSafeInteger(expectedFence)) return failed("OVERFLOW");
  const { binding, generation, domain, subject, window, publicationId, publicationHash, grantId } =
    parsed.data;
  return succeeded({
    binding,
    generation,
    domain,
    subject,
    window,
    publicationId,
    publicationHash,
    grantId,
    expectedFence,
  });
}

function utcMilliseconds(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/u.test(value) &&
    !value.startsWith("0000") &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}

function readLease(
  value: unknown,
  request: ObservedLeaseRequest,
): ObservedConsumerLease | undefined {
  if (!isRecord(value) || Object.keys(value).length !== 4) return;
  const { fence, expiresAt, nextPageIndex, expectedCursor } = value;
  if (!positiveInteger(fence) || !Number.isSafeInteger(fence) || !utcMilliseconds(expiresAt))
    return;
  if (request.expectedFence !== null && request.expectedFence !== fence) return;
  if (
    nextPageIndex !== null &&
    nextPageIndex !== 0 &&
    (!positiveInteger(nextPageIndex) || nextPageIndex > 4095)
  )
    return;
  const cursor = CursorSchema.nullable().safeParse(expectedCursor);
  if (!cursor.success || (cursor.data === null) !== (nextPageIndex === null || nextPageIndex === 0))
    return;
  return { fence, expiresAt, nextPageIndex, expectedCursor: cursor.data };
}

const receiptWitness = [
  "binding",
  "generation",
  "domain",
  "subject",
  "window",
  "publicationId",
  "publicationHash",
  "pageId",
  "pageIndex",
  "pageHash",
  "priorPageHash",
  "expectedCursor",
  "nextCursor",
  "terminalCoverage",
  "through",
] as const;

function readReceipt(value: unknown, request: AppendObservedPageV1): ObservedReceiptV1 | undefined {
  const parsed = ObservedReceiptV1Schema.safeParse(value);
  if (!parsed.success) return;
  const receipt = parsed.data;
  // Require the exact submitted page witness, including ordered versions, before committing.
  const { records } = request;
  if (
    receipt.recordCount !== records.length ||
    !receiptWitness.every((field) => isDeepStrictEqual(request[field], receipt[field]))
  )
    return;
  if (
    !receipt.factRefs.every((member, index) => {
      const fact = records[index];
      return (
        member.factId === fact?.factId &&
        member.sourceVersion === fact.sourceVersion &&
        member.payloadHash === fact.payloadHash
      );
    })
  )
    return;
  return receipt;
}

const appendOperation: Operation<AppendObservedPageV1, ObservedReceiptV1> = {
  sql: appendSql,
  request: readAppendRequest,
  response: readReceipt,
};

const leaseOperation: Operation<ObservedLeaseRequest, ObservedConsumerLease> = {
  sql: leaseSql,
  request: readLeaseRequest,
  response: readLease,
};

function databaseFailure(error: unknown): Failure {
  switch (isRecord(error) ? error.code : undefined) {
    case "42501":
      return failed("FORBIDDEN");
    case "22023":
      return failed("INVALID_INPUT");
    case "22003":
      return failed("OVERFLOW");
    case "OP001":
      return failed("SOURCE_UNAVAILABLE");
    case "OP002":
      return failed("CONFLICT");
    case "OP003":
      return failed("VERSION_MISMATCH");
    case "OP004":
      return failed("NOT_FOUND");
    default:
      return failed("SOURCE_UNAVAILABLE");
  }
}

function encode<I>(
  operation: Operation<I, unknown>,
  value: unknown,
): ObservedResult<{ json: string; dto: I }> {
  try {
    const parsed = operation.request(value);
    if (!parsed.ok) return parsed;
    const json = JSON.stringify(parsed.value);
    return Buffer.byteLength(json, "utf8") > maxBytes
      ? failed("OVERFLOW")
      : succeeded({ json, dto: parsed.value });
  } catch {
    return failed("INVALID_INPUT");
  }
}

async function invoke<I, O>(
  client: PoolClient,
  operation: Operation<I, O>,
  request: { json: string; dto: I },
  principal: string,
): Promise<ObservedResult<O>> {
  let rows: { result: unknown }[];
  try {
    ({ rows } = await client.query<{ result: unknown }>(operation.sql, [request.json, principal]));
  } catch (error) {
    return databaseFailure(error);
  }
  const text = rows[0]?.result;
  if (rows.length !== 1 || typeof text !== "string") return failed("SOURCE_UNAVAILABLE");
  if (Buffer.byteLength(text, "utf8") > maxBytes) return failed("OVERFLOW");
  try {
    const decoded: unknown = JSON.parse(text);
    const result = operation.response(decoded, request.dto);
    return result === undefined ? failed("SOURCE_UNAVAILABLE") : succeeded(result);
  } catch {
    return failed("SOURCE_UNAVAILABLE");
  }
}

async function rollback(client: PoolClient): Promise<boolean> {
  try {
    await client.query("ROLLBACK");
    return true;
  } catch {
    return false;
  }
}

async function transaction<T>(
  pool: ObservedConsumerOptions["pool"],
  work: (client: PoolClient) => Promise<ObservedResult<T>>,
): Promise<ObservedResult<T>> {
  let client: PoolClient | undefined;
  let discard = false;
  let finishing = false;
  const onError = () => {
    discard = true;
  };
  try {
    client = await pool.connect();
    client.on("error", onError);
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='10s'");
    await client.query("SET LOCAL idle_in_transaction_session_timeout='10s'");
    if (discard) return failed("SOURCE_UNAVAILABLE");
    const result = await work(client);
    if (discard) return failed("SOURCE_UNAVAILABLE");
    finishing = true;
    await client.query(result.ok ? "COMMIT" : "ROLLBACK");
    return discard ? failed("SOURCE_UNAVAILABLE") : result;
  } catch {
    // A deferred constraint or a lost commit response leaves the outcome uncertain to the caller.
    if (!client || discard || finishing || !(await rollback(client))) discard = true;
    return failed("SOURCE_UNAVAILABLE");
  } finally {
    client?.off("error", onError);
    client?.release(discard);
  }
}

async function call<I, O>(
  options: ObservedConsumerOptions,
  operation: Operation<I, O>,
  request: I,
): Promise<ObservedResult<O>> {
  const parsed = encode(operation, request);
  if (!parsed.ok) return parsed;
  return transaction(options.pool, (client) =>
    invoke(client, operation, parsed.value, options.principalUserId),
  );
}

export function createObservedConsumer(options: ObservedConsumerOptions): ObservedConsumer {
  const principal = TenantIdSchema.safeParse(options?.principalUserId);
  if (!principal.success || typeof options?.pool?.connect !== "function")
    throw new TypeError("Invalid observed consumer dependencies");
  const bound = { pool: options.pool, principalUserId: principal.data };
  const consumer: ObservedConsumer = {
    acquireObservedLease: (request) => call(bound, leaseOperation, request),
    appendObservedPage: (request) => call(bound, appendOperation, request),
  };
  return Object.freeze(consumer);
}
