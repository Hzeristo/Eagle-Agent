import { createHash, timingSafeEqual } from "node:crypto";
import type http from "node:http";
import * as Data from "effect/Data";
import { ConfigError } from "@mas-chat/config";
import {
  assertNever,
  isCodedDomainError,
  isErrnoCode,
  isJsonObject,
  toErrorRecord,
  type CodedDomainError,
  type DomainErrorCategory,
  type JsonObject,
} from "@mas-chat/protocol";

export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_UPSTREAM_JSON_BYTES = 8 * 1024 * 1024;
export const MAX_PROXY_SLOW_CLIENT_BYTES = 1024 * 1024;
export const WORKBENCH_TOKEN_HEADER = "x-mas-workbench-token";

export const ALLOWED_LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "localhost",
  "[::1]",
  "::1",
]);

export class BadRequestError
  extends Data.TaggedError("BadRequestError")<{
    readonly cause?: unknown;
    readonly code: "bad_request";
    readonly domainCategory: DomainErrorCategory;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(message: string, options?: ErrorOptions) {
    super({
      code: "bad_request",
      domainCategory: "bad_request",
      message,
      ...(options?.cause !== undefined ? { cause: options.cause } : {}),
    });
  }
}

export class UnauthorizedError
  extends Data.TaggedError("UnauthorizedError")<{
    readonly code: "unauthorized";
    readonly domainCategory: DomainErrorCategory;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(message = "Missing or invalid loopback authentication token") {
    super({ code: "unauthorized", domainCategory: "unauthorized", message });
  }
}

export class ForbiddenOriginError
  extends Data.TaggedError("ForbiddenOriginError")<{
    readonly code: "forbidden";
    readonly domainCategory: DomainErrorCategory;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(
    message = "Cross-origin or non-loopback requests are forbidden",
  ) {
    super({ code: "forbidden", domainCategory: "forbidden", message });
  }
}

export class NotFoundError
  extends Data.TaggedError("NotFoundError")<{
    readonly code: "not_found";
    readonly domainCategory: DomainErrorCategory;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(message: string) {
    super({ code: "not_found", domainCategory: "not_found", message });
  }
}

export class PayloadTooLargeError
  extends Data.TaggedError("PayloadTooLargeError")<{
    readonly code: "payload_too_large";
    readonly domainCategory: DomainErrorCategory;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(message = "Payload exceeds allowed byte limit") {
    super({
      code: "payload_too_large",
      domainCategory: "payload_too_large",
      message,
    });
  }
}

export class DaemonGatewayError
  extends Data.TaggedError("DaemonGatewayError")<{
    readonly cause?: unknown;
    readonly code: string;
    readonly details: JsonObject | undefined;
    readonly domainCategory: DomainErrorCategory;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(
    code: string,
    category: DomainErrorCategory,
    message: string,
    options?: ErrorOptions & { readonly details?: JsonObject },
  ) {
    super({
      code,
      domainCategory: category,
      message,
      details: options?.details,
      ...(options?.cause !== undefined ? { cause: options.cause } : {}),
    });
  }
}

export function domainCategoryFromHttpStatus(
  statusCode: number,
): DomainErrorCategory {
  switch (statusCode) {
    case 400:
      return "bad_request";
    case 401:
      return "unauthorized";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 413:
      return "payload_too_large";
    case 422:
      return "unprocessable";
    case 429:
      return "rate_limited";
    default:
      return statusCode >= 400 && statusCode < 500
        ? "bad_request"
        : "upstream_failure";
  }
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function constantTimeTokenMatch(
  provided: string,
  expected: string,
): boolean {
  if (!provided || !expected) return false;
  return timingSafeEqual(sha256Digest(provided), sha256Digest(expected));
}

export function assertLoopbackBindHost(host: string): string {
  const trimmed = host.trim();
  if (!trimmed || !ALLOWED_LOOPBACK_HOSTS.has(trimmed.toLowerCase())) {
    throw new ForbiddenOriginError(
      `Non-loopback bind host '${host}' is forbidden`,
    );
  }
  return trimmed === "[::1]" ? "::1" : trimmed;
}

/**
 * Blocks DNS-rebinding (`evil.rebind.example:8787` -> `127.0.0.1`) and Host header
 * credential/path smuggling by parsing `http://${trimmed}` and returning the sanitized URL.
 */
export function verifyLoopbackHost(hostHeader: string | undefined): URL {
  const trimmed = hostHeader?.trim();
  if (!trimmed) {
    throw new ForbiddenOriginError("Missing Host header on loopback request");
  }
  if (/[@/\\?#\s]/.test(trimmed)) {
    throw new ForbiddenOriginError("Malformed Host header on loopback request");
  }
  const normalized = trimmed.toLowerCase() === "::1" ? "[::1]" : trimmed;
  let parsedHost: URL;
  try {
    parsedHost = new URL(`http://${normalized}`);
  } catch {
    throw new ForbiddenOriginError("Malformed Host header on loopback request");
  }
  if (
    parsedHost.username !== "" ||
    parsedHost.password !== "" ||
    parsedHost.pathname !== "/" ||
    parsedHost.search !== "" ||
    parsedHost.hash !== "" ||
    !ALLOWED_LOOPBACK_HOSTS.has(parsedHost.hostname.toLowerCase())
  ) {
    throw new ForbiddenOriginError(
      `Non-loopback Host header '${parsedHost.hostname}' is forbidden`,
    );
  }
  return parsedHost;
}

export function verifyLoopbackOrigin(
  originHeader: string | undefined,
  secFetchSiteHeader?: string | string[],
): void {
  const secFetchSite =
    typeof secFetchSiteHeader === "string"
      ? secFetchSiteHeader.trim().toLowerCase()
      : undefined;
  if (secFetchSite === "cross-site") {
    throw new ForbiddenOriginError("Cross-site browser requests are forbidden");
  }
  if (originHeader === undefined) return;
  const trimmed = originHeader.trim();
  if (!trimmed) {
    throw new ForbiddenOriginError();
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ForbiddenOriginError();
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    !ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    throw new ForbiddenOriginError();
  }
}

export function verifyBearerToken(
  authorizationHeader: string | undefined,
  expectedToken: string,
): void {
  if (!authorizationHeader || !expectedToken) {
    throw new UnauthorizedError();
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  if (!match?.[1] || !constantTimeTokenMatch(match[1], expectedToken)) {
    throw new UnauthorizedError();
  }
}

/**
 * Verifies header/Bearer authentication without cookies (`127.0.0.1` cookies are shared
 * across all ports on the host, so loopback web gateways authenticate strictly via
 * per-instance header or Bearer tokens).
 */
export function verifyHeaderOrBearerToken(
  req: http.IncomingMessage,
  primaryToken: string,
  options?: {
    readonly headerName?: string;
    readonly secondaryBearerToken?: string;
  },
): void {
  const headerName = options?.headerName ?? WORKBENCH_TOKEN_HEADER;
  const headerVal = req.headers[headerName];
  if (
    typeof headerVal === "string" &&
    constantTimeTokenMatch(headerVal.trim(), primaryToken)
  ) {
    return;
  }

  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string") {
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    const bearer = match?.[1] ?? "";
    if (
      constantTimeTokenMatch(bearer, primaryToken) ||
      (options?.secondaryBearerToken !== undefined &&
        constantTimeTokenMatch(bearer, options.secondaryBearerToken))
    ) {
      return;
    }
  }

  throw new UnauthorizedError();
}

export function enforceLoopbackRequestUrl(req: http.IncomingMessage): URL {
  const parsedHost = verifyLoopbackHost(req.headers.host);
  verifyLoopbackOrigin(req.headers.origin, req.headers["sec-fetch-site"]);

  const rawTarget = req.url ?? "/";
  if (!rawTarget.startsWith("/") || rawTarget.startsWith("//")) {
    throw new BadRequestError("Request target must be an origin-form path");
  }
  let url: URL;
  try {
    url = new URL(rawTarget, `http://${parsedHost.host}`);
  } catch (error) {
    throw new BadRequestError("Malformed request URL", { cause: error });
  }
  if (url.host !== parsedHost.host) {
    throw new BadRequestError("Request target must be an origin-form path");
  }
  return url;
}

export function enforceLoopbackZeroTrust(
  req: http.IncomingMessage,
  expectedBearerToken: string,
): URL {
  const url = enforceLoopbackRequestUrl(req);
  verifyBearerToken(req.headers.authorization, expectedBearerToken);
  return url;
}

export function safeDecodePathParam(
  raw: string,
  label = "path parameter",
): string {
  try {
    return decodeURIComponent(raw);
  } catch (error) {
    throw new BadRequestError(`Malformed percent-encoding in ${label}`, {
      cause: error,
    });
  }
}

export async function readBodyBuffer(
  req: http.IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
): Promise<Buffer> {
  const declaredLength = Number(req.headers["content-length"] ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new PayloadTooLargeError(
      `Request body exceeds ${Math.round(maxBytes / 1024)} KiB limit`,
    );
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new PayloadTooLargeError(
        `Request body exceeds ${Math.round(maxBytes / 1024)} KiB limit`,
      );
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
): Promise<JsonObject> {
  const raw = (await readBodyBuffer(req, maxBytes)).toString("utf8").trim();
  if (!raw) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new BadRequestError("Request body must be valid JSON", {
      cause: error,
    });
  }
  if (!isJsonObject(parsed)) {
    throw new BadRequestError("Request body must be a JSON object");
  }
  return parsed;
}

export function statusForHttpError(error: unknown): number {
  if (error instanceof ConfigError) return 400;
  if (isErrnoCode(error, "ENOENT")) return 404;
  if (!isCodedDomainError(error)) return 500;
  switch (error.domainCategory) {
    case "bad_request":
      return 400;
    case "unauthorized":
      return 401;
    case "forbidden":
      return 403;
    case "not_found":
      return 404;
    case "conflict":
      return 409;
    case "payload_too_large":
      return 413;
    case "unprocessable":
      return 422;
    case "rate_limited":
      return 429;
    case "upstream_failure":
      return 502;
    default:
      return assertNever(error.domainCategory);
  }
}

export function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(`${JSON.stringify(payload)}\n`);
}

export function sendHttpError(
  res: http.ServerResponse,
  error: unknown,
  explicitStatusCode?: number,
): void {
  const statusCode = explicitStatusCode ?? statusForHttpError(error);
  const serialized = toErrorRecord(error);
  const extraTopLevel =
    isJsonObject(serialized.details) && serialized.code === "board_conflict"
      ? serialized.details
      : {};
  sendJson(res, statusCode, {
    ok: false,
    ...extraTopLevel,
    error: serialized,
  });
}

export function wantsEventStream(
  req: http.IncomingMessage,
  url: URL,
): boolean {
  if (url.searchParams.has("stream")) {
    const all = url.searchParams.getAll("stream");
    if (all.length > 1) {
      throw new BadRequestError("Duplicate query parameter 'stream'");
    }
    const raw = all[0]!;
    if (raw === "1" || raw === "true") return true;
    if (raw === "0" || raw === "false") return false;
    throw new BadRequestError("stream must be one of: 1, true, 0, false");
  }
  const accept = req.headers.accept ?? "";
  return accept.includes("text/event-stream");
}
