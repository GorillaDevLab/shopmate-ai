import { Buffer } from "node:buffer";
import { isDeepStrictEqual } from "node:util";
import {
  ObservedPublicationReadV1Schema,
  ObservedPublicationRequestV1Schema,
  ObservedPublicationV1Schema,
  ObservedPublishedPageV1Schema,
  SourceVersionSchema,
  TenantIdSchema,
  type ObservedErrorCode,
  type ObservedPublicationReadV1,
  type ObservedPublicationRequestV1,
  type ObservedPublicationV1,
  type ObservedPublishedPageV1,
  type ObservedPublisherPort,
  type ObservedResult,
} from "@shopmate/contracts";
import type { Pool, PoolClient } from "pg";

const maxRequestBytes = 8 * 1024;
// One original source page plus both stored headers and JSON framing.
const maxResultBytes = 1024 * 1024 + 2 * 8 * 1024 + 64;
const publishSql = "SELECT observed_publication.publish($1::jsonb,$2::text)::text AS result";
const readPageSql = "SELECT observed_publication.read_page($1::jsonb,$2::text)::text AS result";
const supportedModelVersion = ObservedPublicationRequestV1Schema.unwrap().shape.modelVersion.value;

export interface ObservedPublisherOptions {
  readonly pool: Pick<Pool, "connect">;
  /** The authenticated service principal for this restricted connection pool. */
  readonly principalUserId: string;
}

type Failure = Extract<ObservedResult<never>, { ok: false }>;
type Decoder<T> = {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
};
type EncodedRequest<T> = Readonly<{ request: T; json: string }>;
type PublicationOperation<I, O> = Readonly<{
  sql: typeof publishSql | typeof readPageSql;
  request: Decoder<I>;
  classifyInvalidRequest?(input: unknown): ObservedErrorCode;
  result: Decoder<O>;
  matches(request: I, result: O): boolean;
}>;

function failure(code: ObservedErrorCode): Failure {
  return { ok: false, error: { code } };
}

function databaseFailure(error: unknown): Failure {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
  switch (code) {
    case "42501":
      return failure("FORBIDDEN");
    case "22023":
      return failure("INVALID_INPUT");
    case "22003":
      return failure("OVERFLOW");
    case "OP001":
      return failure("SOURCE_UNAVAILABLE");
    case "OP002":
      return failure("CONFLICT");
    case "OP003":
      return failure("VERSION_MISMATCH");
    case "OP004":
      return failure("NOT_FOUND");
    default:
      return failure("SOURCE_UNAVAILABLE");
  }
}

function classifyInvalidPublishRequest(input: unknown): ObservedErrorCode {
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input) ||
    !("modelVersion" in input) ||
    !("expectedSequence" in input)
  )
    return "INVALID_INPUT";
  const { modelVersion, expectedSequence } = input;
  const unsupported =
    modelVersion !== supportedModelVersion && SourceVersionSchema.safeParse(modelVersion).success;
  const overflow =
    typeof expectedSequence === "number" &&
    Number.isInteger(expectedSequence) &&
    expectedSequence > Number.MAX_SAFE_INTEGER;
  if (!unsupported && !overflow) return "INVALID_INPUT";

  // Check the remaining shape and partition rules with only these two bounds restored.
  const candidate = {
    ...input,
    modelVersion: unsupported ? supportedModelVersion : modelVersion,
    expectedSequence: overflow ? Number.MAX_SAFE_INTEGER : expectedSequence,
  };
  if (!ObservedPublicationRequestV1Schema.safeParse(candidate).success) return "INVALID_INPUT";
  return overflow ? "OVERFLOW" : "VERSION_MISMATCH";
}

function encodeRequest<T>(
  schema: Decoder<T>,
  input: unknown,
  classifyInvalidRequest?: (input: unknown) => ObservedErrorCode,
): ObservedResult<EncodedRequest<T>> {
  try {
    const parsed = schema.safeParse(input);
    if (!parsed.success) return failure(classifyInvalidRequest?.(input) ?? "INVALID_INPUT");
    const json = JSON.stringify(parsed.data);
    if (typeof json !== "string") return failure("INVALID_INPUT");
    if (Buffer.byteLength(json, "utf8") > maxRequestBytes) return failure("OVERFLOW");
    return { ok: true, value: { request: parsed.data, json } };
  } catch {
    return failure("INVALID_INPUT");
  }
}

function decodeResult<T>(schema: Decoder<T>, text: unknown): ObservedResult<T> {
  if (typeof text !== "string") return failure("SOURCE_UNAVAILABLE");
  if (Buffer.byteLength(text, "utf8") > maxResultBytes) return failure("OVERFLOW");
  try {
    const data: unknown = JSON.parse(text);
    const parsed = schema.safeParse(data);
    return parsed.success ? { ok: true, value: parsed.data } : failure("SOURCE_UNAVAILABLE");
  } catch {
    return failure("SOURCE_UNAVAILABLE");
  }
}

type Partition = Pick<
  ObservedPublicationV1,
  "binding" | "generation" | "domain" | "subject" | "window"
>;

function samePartition(request: Partition, publication: Partition): boolean {
  return (
    request.generation === publication.generation &&
    request.domain === publication.domain &&
    isDeepStrictEqual(request.binding, publication.binding) &&
    isDeepStrictEqual(request.subject, publication.subject) &&
    isDeepStrictEqual(request.window, publication.window)
  );
}

const publish: PublicationOperation<ObservedPublicationRequestV1, ObservedPublicationV1> = {
  sql: publishSql,
  request: ObservedPublicationRequestV1Schema,
  classifyInvalidRequest: classifyInvalidPublishRequest,
  result: ObservedPublicationV1Schema,
  matches: (request, publication) =>
    samePartition(request, publication) &&
    request.through === publication.through &&
    request.modelVersion === publication.modelVersion &&
    request.configHash === publication.configHash &&
    request.expectedSequence === publication.publicationSequence,
};

const readPage: PublicationOperation<ObservedPublicationReadV1, ObservedPublishedPageV1> = {
  sql: readPageSql,
  request: ObservedPublicationReadV1Schema,
  result: ObservedPublishedPageV1Schema,
  matches: (request, page) =>
    samePartition(request, page.publication) &&
    request.publicationId === page.publication.publicationId &&
    request.publicationHash === page.publication.publicationHash &&
    request.pageIndex === page.pageIndex,
};

async function begin(client: PoolClient): Promise<void> {
  await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
  await client.query("SET LOCAL lock_timeout='5s'");
  await client.query("SET LOCAL statement_timeout='10s'");
  await client.query("SET LOCAL idle_in_transaction_session_timeout='10s'");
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
  pool: ObservedPublisherOptions["pool"],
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
    await begin(client);
    if (discard) return failure("SOURCE_UNAVAILABLE");
    const result = await work(client);
    if (discard) return failure("SOURCE_UNAVAILABLE");
    finishing = true;
    await client.query(result.ok ? "COMMIT" : "ROLLBACK");
    return discard ? failure("SOURCE_UNAVAILABLE") : result;
  } catch {
    // A failed commit or connection error leaves the connection state uncertain.
    if (!client || discard || finishing || !(await rollback(client))) discard = true;
    return failure("SOURCE_UNAVAILABLE");
  } finally {
    client?.off("error", onError);
    client?.release(discard);
  }
}

async function invoke<I, O>(
  client: PoolClient,
  operation: PublicationOperation<I, O>,
  input: EncodedRequest<I>,
  principalUserId: string,
): Promise<ObservedResult<O>> {
  let rows: { result: unknown }[];
  try {
    ({ rows } = await client.query<{ result: unknown }>(operation.sql, [
      input.json,
      principalUserId,
    ]));
  } catch (error) {
    return databaseFailure(error);
  }
  if (rows.length !== 1) return failure("SOURCE_UNAVAILABLE");
  const decoded = decodeResult(operation.result, rows[0]?.result);
  if (!decoded.ok) return decoded;
  return operation.matches(input.request, decoded.value) ? decoded : failure("SOURCE_UNAVAILABLE");
}

async function call<I, O>(
  options: ObservedPublisherOptions,
  operation: PublicationOperation<I, O>,
  request: I,
): Promise<ObservedResult<O>> {
  const input = encodeRequest(operation.request, request, operation.classifyInvalidRequest);
  if (!input.ok) return input;
  return transaction(options.pool, (client) =>
    invoke(client, operation, input.value, options.principalUserId),
  );
}

export function createObservedPublisher(options: ObservedPublisherOptions): ObservedPublisherPort {
  const principal = TenantIdSchema.safeParse(options?.principalUserId);
  if (!principal.success || typeof options?.pool?.connect !== "function")
    throw new TypeError("Invalid observed publisher dependencies");
  const bound = { pool: options.pool, principalUserId: principal.data };
  const publisher: ObservedPublisherPort = {
    publishObserved: (request) => call(bound, publish, request),
    readPublishedPage: (request) => call(bound, readPage, request),
  };
  return Object.freeze(publisher);
}
