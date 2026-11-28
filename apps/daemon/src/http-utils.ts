import { createHash, timingSafeEqual } from "node:crypto";
import type http from "node:http";
import {
  assertNever,
  isCodedDomainError,
  isJsonObject,
  toErrorRecord,
  type CodedDomainError,
  type DomainErrorCategory,
  type JsonObject,
} from "@mas-chat/protocol";

export const MAX_BODY_BYTES = 256 * 1024;

export const ALLOWED_LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "localhost",
  "[::1]",
  "::1",
]);

export class BadRequestError extends Error implements CodedDomainError {
  readonly code = "bad_request" as const;
  readonly domainCategory: DomainErrorCategory = "bad_request";

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BadRequestError";
  }
}

export class UnauthorizedError extends Error implements CodedDomainError {
  readonly code = "unauthorized" as const;
  readonly domainCategory: DomainErrorCategory = "unauthorized";

  constructor(message = "Missing or invalid daemon bearer token") {
    super(message);
    this.name = "UnauthorizedError";
  }
}

export class ForbiddenOriginError extends Error implements CodedDomainError {
  readonly code = "forbidden" as const;
  readonly domainCategory: DomainErrorCategory = "forbidden";

  constructor(
    message = "Cross-origin or non-loopback requests to local daemon are forbidden",
  ) {
    super(message);
    this.name = "ForbiddenOriginError";
  }
}

export class NotFoundError extends Error implements CodedDomainError {
  readonly code = "not_found" as const;
  readonly domainCategory: DomainErrorCategory = "not_found";

  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

export class PayloadTooLargeError extends Error implements CodedDomainError {
  readonly code = "payload_too_large" as const;
  readonly domainCategory: DomainErrorCategory = "payload_too_large";

  constructor(message = "Request body exceeds 256 KiB limit") {
    super(message);
    this.name = "PayloadTooLargeError";
  }
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function assertLoopbackBindHost(host: string): string {
  const trimmed = host.trim();
  if (!trimmed || !ALLOWED_LOOPBACK_HOSTS.has(trimmed.toLowerCase())) {
    throw new ForbiddenOriginError(
      `Non-loopback daemon bind host '${host}' is forbidden`,
    );
  }
  return trimmed === "[::1]" ? "::1" : trimmed;
}

export function verifyBearerToken(
  authorizationHeader: string | undefined,
  expectedToken: string,
): void {
  if (!authorizationHeader || !expectedToken) {
    throw new UnauthorizedError();
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  if (!match?.[1]) {
    throw new UnauthorizedError();
  }
  const providedHash = sha256Digest(match[1]);
  const expectedHash = sha256Digest(expectedToken);
  if (!timingSafeEqual(providedHash, expectedHash)) {
    throw new UnauthorizedError();
  }
}

/**
 * Blocks DNS-rebinding (`evil.rebind.example:8787` -> `127.0.0.1`) and Host header
 * credential/path smuggling by parsing `http://${trimmed}` and returning the sanitized URL.
 */
export function verifyLoopbackHost(hostHeader: string | undefined): URL {
  const trimmed = hostHeader?.trim();
  if (!trimmed) {
    throw new ForbiddenOriginError("Missing Host header on local daemon request");
  }
  if (/[@/\\?#\s]/.test(trimmed)) {
    throw new ForbiddenOriginError("Malformed Host header on local daemon request");
  }
  const normalized = trimmed.toLowerCase() === "::1" ? "[::1]" : trimmed;
  let parsedHost: URL;
  try {
    parsedHost = new URL(`http://${normalized}`);
  } catch {
    throw new ForbiddenOriginError("Malformed Host header on local daemon request");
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

export function verifyLoopbackOrigin(originHeader: string | undefined): void {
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

/**
 * Line-1 non-bypassable loopback zero-trust perimeter for every local daemon HTTP request
 * (including `/api/ping`): validates `Host`, `Origin`, constant-time Bearer token, and
 * returns a sanitized origin-form `URL`.
 */
export function enforceLoopbackZeroTrust(
  req: http.IncomingMessage,
  expectedToken: string,
): URL {
  const parsedHost = verifyLoopbackHost(req.headers.host);
  verifyLoopbackOrigin(req.headers.origin);
  verifyBearerToken(req.headers.authorization, expectedToken);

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

export function safeDecodePathParam(raw: string, label = "path parameter"): string {
  try {
    return decodeURIComponent(raw);
  } catch (error) {
    throw new BadRequestError(`Malformed percent-encoding in ${label}`, {
      cause: error,
    });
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

export function sendDaemonError(
  res: http.ServerResponse,
  error: unknown,
): void {
  const statusCode = statusForDaemonError(error);
  sendJson(res, statusCode, {
    ok: false,
    error: toErrorRecord(error),
  });
}

export function statusForDaemonError(error: unknown): number {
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

export async function readJsonBody(
  req: http.IncomingMessage,
): Promise<JsonObject> {
  const declaredLength = Number(req.headers["content-length"] ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    throw new PayloadTooLargeError();
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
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
