import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import type http from "node:http";
import path from "node:path";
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

import { WORKBENCH_TOKEN_HEADER } from "./workbench-client.js";

export { WORKBENCH_TOKEN_HEADER };
export const MAX_WEB_BODY_BYTES = 256 * 1024;
export const WORKBENCH_COOKIE_NAME = "mas_wb_session";

export const ALLOWED_LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "localhost",
  "[::1]",
  "::1",
]);

const STATIC_CSP =
  "default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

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

  constructor(message = "Missing or invalid workbench authentication token") {
    super(message);
    this.name = "UnauthorizedError";
  }
}

export class ForbiddenOriginError extends Error implements CodedDomainError {
  readonly code = "forbidden" as const;
  readonly domainCategory: DomainErrorCategory = "forbidden";

  constructor(
    message = "Cross-origin or non-loopback requests to local workbench are forbidden",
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

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  return timingSafeEqual(sha256Digest(provided), sha256Digest(expected));
}

export function assertLoopbackBindHost(host: string): string {
  const trimmed = host.trim();
  if (!trimmed || !ALLOWED_LOOPBACK_HOSTS.has(trimmed.toLowerCase())) {
    throw new ForbiddenOriginError(
      `Non-loopback web bind host '${host}' is forbidden`,
    );
  }
  return trimmed === "[::1]" ? "::1" : trimmed;
}

export function verifyLoopbackHost(hostHeader: string | undefined): URL {
  const trimmed = hostHeader?.trim();
  if (!trimmed || /[@/\\?#\s]/.test(trimmed)) {
    throw new ForbiddenOriginError("Missing or malformed Host header");
  }
  const normalized = trimmed.toLowerCase() === "::1" ? "[::1]" : trimmed;
  let parsedHost: URL;
  try {
    parsedHost = new URL(`http://${normalized}`);
  } catch {
    throw new ForbiddenOriginError("Malformed Host header");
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
  secFetchSiteHeader: string | string[] | undefined,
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

function parseCookieValue(
  cookieHeader: string | undefined,
  cookieName: string,
): string | undefined {
  if (!cookieHeader) return undefined;
  for (const rawPart of cookieHeader.split(";")) {
    const eqIdx = rawPart.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = rawPart.slice(0, eqIdx).trim();
    if (key !== cookieName) continue;
    return rawPart.slice(eqIdx + 1).trim();
  }
  return undefined;
}

export function verifyWorkbenchApiAuth(
  req: http.IncomingMessage,
  workbenchToken: string,
  daemonToken?: string,
): void {
  const headerVal = req.headers[WORKBENCH_TOKEN_HEADER];
  if (
    typeof headerVal === "string" &&
    constantTimeTokenMatch(headerVal.trim(), workbenchToken)
  ) {
    return;
  }

  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string") {
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    const bearer = match?.[1] ?? "";
    if (
      constantTimeTokenMatch(bearer, workbenchToken) ||
      (daemonToken !== undefined && constantTimeTokenMatch(bearer, daemonToken))
    ) {
      return;
    }
  }

  // Allow HttpOnly SameSite=Strict session cookie strictly on safe GET/HEAD reads (e.g. EventSource).
  if (req.method === "GET" || req.method === "HEAD") {
    const cookieVal = parseCookieValue(req.headers.cookie, WORKBENCH_COOKIE_NAME);
    if (cookieVal && constantTimeTokenMatch(cookieVal, workbenchToken)) {
      return;
    }
  }

  throw new UnauthorizedError();
}

export function enforceWorkbenchPerimeter(req: http.IncomingMessage): URL {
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

export function sendJson(
  response: http.ServerResponse,
  statusCode: number,
  value: unknown,
): void {
  if (response.headersSent || response.destroyed) return;
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(`${JSON.stringify(value)}\n`);
}

export function sendError(
  response: http.ServerResponse,
  statusCode: number,
  error: unknown,
): void {
  sendJson(response, statusCode, { ok: false, error: toErrorRecord(error) });
}

export function statusForError(error: unknown): number {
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

export async function readBodyBuffer(
  request: http.IncomingMessage,
): Promise<Buffer> {
  const declaredLength = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_WEB_BODY_BYTES) {
    throw new PayloadTooLargeError();
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_WEB_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

export async function readJsonBody(
  request: http.IncomingMessage,
): Promise<JsonObject> {
  const raw = (await readBodyBuffer(request)).toString("utf8").trim();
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

function contentType(filePath: string): string {
  switch (path.extname(filePath)) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".woff2":
      return "font/woff2";
    case ".svg":
      return "image/svg+xml";
    default:
      return "application/octet-stream";
  }
}

export async function serveStatic(
  response: http.ServerResponse,
  publicDirectory: string,
  pathname: string,
  workbenchToken: string,
): Promise<void> {
  const isEntryHtml = pathname === "/" || pathname === "/index.html";
  const relative = pathname === "/" ? "index.html" : pathname.slice(1);
  let decodedRelative: string;
  try {
    decodedRelative = decodeURIComponent(relative);
  } catch (error) {
    sendError(
      response,
      400,
      new BadRequestError("Malformed asset path encoding", { cause: error }),
    );
    return;
  }

  const filePath = path.resolve(publicDirectory, decodedRelative);
  const root = `${path.resolve(publicDirectory)}${path.sep}`;
  if (!filePath.startsWith(root)) {
    sendError(response, 400, new BadRequestError("Invalid asset path"));
    return;
  }

  try {
    let body = await readFile(filePath);
    const headers: Record<string, string> = {
      "Content-Type": contentType(filePath),
      "Cache-Control": "no-cache",
      "Content-Security-Policy": STATIC_CSP,
      "X-Content-Type-Options": "nosniff",
    };

    if (isEntryHtml) {
      const html = body.toString("utf8");
      const metaTag = `<meta name="mas-wb-token" content="${workbenchToken}" />`;
      const injected = html.includes("</head>")
        ? html.replace("</head>", `    ${metaTag}\n  </head>`)
        : `${metaTag}\n${html}`;
      body = Buffer.from(injected, "utf8");
      headers["Cache-Control"] = "no-store";
      headers["Set-Cookie"] =
        `${WORKBENCH_COOKIE_NAME}=${workbenchToken}; HttpOnly; SameSite=Strict; Path=/`;
    }

    response.writeHead(200, headers);
    response.end(body);
  } catch {
    sendError(response, 404, new NotFoundError("Asset not found"));
  }
}
