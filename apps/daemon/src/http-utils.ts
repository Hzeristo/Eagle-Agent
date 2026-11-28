import { createHash, timingSafeEqual } from "node:crypto";
import type http from "node:http";
import { ConfigError } from "@mas-chat/config";
import { DaemonKernelError } from "@mas-chat/daemon-core";
import { MemorySandboxError } from "@mas-chat/memory";
import {
  isJsonObject,
  RunInterruptedError,
  toErrorRecord,
  type JsonObject,
} from "@mas-chat/protocol";
import { InvalidSessionIdError, SessionStateError } from "@mas-chat/storage";

const MAX_BODY_BYTES = 256 * 1024;
const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export class BadRequestError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BadRequestError";
  }
}

export class UnauthorizedError extends Error {
  constructor(message = "Missing or invalid daemon bearer token") {
    super(message);
    this.name = "UnauthorizedError";
  }
}

export class ForbiddenOriginError extends Error {
  constructor(message = "Cross-origin or non-loopback requests to local daemon are forbidden") {
    super(message);
    this.name = "ForbiddenOriginError";
  }
}

export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function verifyBearerToken(
  authorizationHeader: string | undefined,
  expectedToken: string,
): void {
  if (!authorizationHeader) {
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
 * Blocks DNS-rebinding attacks (`evil.rebind.example:8787` -> `127.0.0.1`) by requiring
 * every HTTP request's `Host` header to name an explicit loopback hostname.
 */
export function verifyLoopbackHost(hostHeader: string | undefined): void {
  const trimmed = hostHeader?.trim();
  if (!trimmed) {
    throw new ForbiddenOriginError("Missing Host header on local daemon request");
  }
  let parsed: URL;
  try {
    parsed = new URL(`http://${trimmed}`);
  } catch {
    throw new ForbiddenOriginError("Malformed Host header on local daemon request");
  }
  if (!ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new ForbiddenOriginError(
      `Non-loopback Host header '${parsed.hostname}' is forbidden`,
    );
  }
}

export function verifyLoopbackOrigin(originHeader: string | undefined): void {
  if (!originHeader) return;
  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    throw new ForbiddenOriginError();
  }
  if (!ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new ForbiddenOriginError();
  }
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

export function optionalNonNegativeInt(
  raw: unknown,
  field: string,
): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  let n: number;
  if (typeof raw === "number") {
    n = raw;
  } else if (typeof raw === "string" && raw.trim() !== "") {
    n = Number(raw.trim());
  } else {
    throw new BadRequestError(`${field} must be a non-negative integer`);
  }
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new BadRequestError(`${field} must be a non-negative integer`);
  }
  return n;
}

export function optionalPositiveInt(
  raw: unknown,
  field: string,
): number | undefined {
  const n = optionalNonNegativeInt(raw, field);
  if (n !== undefined && n < 1) {
    throw new BadRequestError(`${field} must be a positive integer`);
  }
  return n;
}

export function optionalEnum<const T extends readonly string[]>(
  raw: unknown,
  allowed: T,
  field: string,
): T[number] | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" || !allowed.includes(raw)) {
    throw new BadRequestError(`${field} must be one of: ${allowed.join(", ")}`);
  }
  return raw as T[number];
}

export function requireEnum<const T extends readonly string[]>(
  raw: unknown,
  allowed: T,
  field: string,
): T[number] {
  const value = optionalEnum(raw, allowed, field);
  if (value === undefined) {
    throw new BadRequestError(`${field} must be one of: ${allowed.join(", ")}`);
  }
  return value;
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
  if (error instanceof UnauthorizedError) return 401;
  if (error instanceof ForbiddenOriginError) return 403;
  if (error instanceof NotFoundError) return 404;
  if (
    error instanceof BadRequestError ||
    error instanceof ConfigError ||
    error instanceof InvalidSessionIdError
  ) {
    return 400;
  }
  if (error instanceof SessionStateError) {
    return /^Unknown\b/i.test(error.message) ? 404 : 409;
  }
  if (error instanceof DaemonKernelError) {
    switch (error.code) {
      case "unknown_bot":
      case "unknown_job":
        return 404;
      case "bot_busy":
      case "job_not_active":
      case "dream_locked":
        return 409;
      case "daily_budget_exceeded":
        return 429;
      case "dream_disabled":
      case "invalid_arguments":
      case "invalid_brief":
        return 400;
    }
  }
  if (error instanceof MemorySandboxError) {
    return error.code === "not_found" ? 404 : 400;
  }
  if (error instanceof RunInterruptedError) {
    return 409;
  }
  return 500;
}

export async function readJsonBody(
  req: http.IncomingMessage,
): Promise<JsonObject> {
  const declaredLength = Number(req.headers["content-length"] ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    throw new BadRequestError("Request body exceeds 256 KB limit");
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new BadRequestError("Request body exceeds 256 KB limit");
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
  const queryStream = url.searchParams.get("stream");
  if (queryStream === "1" || queryStream === "true") return true;
  if (queryStream === "0" || queryStream === "false") return false;
  const accept = req.headers.accept ?? "";
  return accept.includes("text/event-stream");
}

export function openSseStream(
  res: http.ServerResponse,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-store",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    ...extraHeaders,
  });
  res.flushHeaders();
}

export function writeSseFrame(
  res: http.ServerResponse,
  frame: {
    readonly data: unknown;
    readonly event?: string;
    readonly id?: number | string;
  },
): void {
  if (res.destroyed || res.writableEnded) return;
  const lines: string[] = [];
  if (frame.id !== undefined) {
    lines.push(`id: ${String(frame.id)}`);
  }
  if (frame.event) {
    lines.push(`event: ${frame.event}`);
  }
  lines.push(`data: ${JSON.stringify(frame.data)}`);
  res.write(`${lines.join("\n")}\n\n`);
}
