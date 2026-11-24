import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";

import {
  SessionCommandConflictError,
  SessionRunOwnedError,
} from "@mas-chat/application";
import { ConfigError } from "@mas-chat/config";
import {
  isJsonObject,
  RunInterruptedError,
  toErrorRecord,
  type NormalizedEvent,
} from "@mas-chat/protocol";
import { InvalidSessionIdError, SessionStateError } from "@mas-chat/storage";

const MAX_BODY_BYTES = 64 * 1024;

export class BadRequestError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BadRequestError";
  }
}

export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

function jsonHeaders(contentType = "application/json; charset=utf-8") {
  return {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
  };
}

export function sendJson(
  response: http.ServerResponse,
  statusCode: number,
  value: unknown,
): void {
  response.writeHead(statusCode, jsonHeaders());
  response.end(JSON.stringify(value));
}

export function sendError(
  response: http.ServerResponse,
  statusCode: number,
  error: unknown,
): void {
  sendJson(response, statusCode, { error: toErrorRecord(error) });
}

export async function readBody(
  request: http.IncomingMessage,
): Promise<unknown> {
  const declaredLength = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    throw new BadRequestError("Request body is too large");
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new BadRequestError("Request body is too large");
    }
    chunks.push(buffer);
  }

  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text === "") {
    return {};
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new BadRequestError("Request body must be valid JSON", {
      cause: error,
    });
  }
}

function streamHeaders() {
  return {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-store",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  };
}

function writeSse(response: http.ServerResponse, value: unknown): void {
  response.write(`data: ${JSON.stringify(value)}\n\n`);
}

export async function streamEvents(
  response: http.ServerResponse,
  events: AsyncIterable<NormalizedEvent>,
  headers: Record<string, string> = {},
): Promise<void> {
  let connected = true;
  response.on("close", () => {
    connected = false;
  });
  response.writeHead(200, { ...streamHeaders(), ...headers });
  response.flushHeaders();

  try {
    for await (const event of events) {
      if (connected && !response.destroyed) {
        writeSse(response, event);
      }
    }
  } catch (error) {
    if (connected && !response.destroyed) {
      writeSse(response, {
        kind: "error",
        sourceType: "server.error",
        error: toErrorRecord(error),
      });
    }
  } finally {
    if (connected && !response.destroyed) {
      response.end();
    }
  }
}

export function statusForError(error: unknown): number {
  if (error instanceof BadRequestError || error instanceof ConfigError) {
    return 400;
  }
  if (
    error instanceof NotFoundError ||
    error instanceof InvalidSessionIdError ||
    (isJsonObject(error) && error.code === "ENOENT")
  ) {
    return 404;
  }
  if (
    error instanceof SessionRunOwnedError ||
    error instanceof SessionCommandConflictError ||
    error instanceof SessionStateError ||
    error instanceof RunInterruptedError
  ) {
    return 409;
  }
  return 500;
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
): Promise<void> {
  const relative = pathname === "/" ? "index.html" : pathname.slice(1);
  const filePath = path.resolve(publicDirectory, decodeURIComponent(relative));
  const root = `${path.resolve(publicDirectory)}${path.sep}`;
  if (!filePath.startsWith(root)) {
    sendError(response, 400, new BadRequestError("Invalid asset path"));
    return;
  }

  try {
    const body = await readFile(filePath);
    response.writeHead(200, {
      "Content-Type": contentType(filePath),
      "Cache-Control": "no-cache",
      "Content-Security-Policy":
        "default-src 'self'; connect-src 'self'; style-src 'self'; script-src 'self'",
    });
    response.end(body);
  } catch {
    sendError(response, 404, new NotFoundError("Asset not found"));
  }
}
