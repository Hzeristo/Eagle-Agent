import { readFile } from "node:fs/promises";
import type http from "node:http";
import path from "node:path";
import {
  ALLOWED_LOOPBACK_HOSTS,
  assertLoopbackBindHost,
  BadRequestError,
  enforceLoopbackRequestUrl as enforceWorkbenchPerimeter,
  ForbiddenOriginError,
  MAX_BODY_BYTES as MAX_WEB_BODY_BYTES,
  NotFoundError,
  PayloadTooLargeError,
  readBodyBuffer,
  readJsonBody,
  sendHttpError,
  sendJson,
  statusForHttpError as statusForError,
  UnauthorizedError,
  verifyHeaderOrBearerToken,
  verifyLoopbackHost,
  verifyLoopbackOrigin,
  WORKBENCH_TOKEN_HEADER,
} from "@mas-chat/loopback";

export {
  ALLOWED_LOOPBACK_HOSTS,
  assertLoopbackBindHost,
  BadRequestError,
  enforceWorkbenchPerimeter,
  ForbiddenOriginError,
  MAX_WEB_BODY_BYTES,
  NotFoundError,
  PayloadTooLargeError,
  readBodyBuffer,
  readJsonBody,
  sendJson,
  statusForError,
  UnauthorizedError,
  verifyLoopbackHost,
  verifyLoopbackOrigin,
  WORKBENCH_TOKEN_HEADER,
};

const STATIC_CSP =
  "default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

export function verifyWorkbenchApiAuth(
  req: http.IncomingMessage,
  workbenchToken: string,
  daemonToken?: string,
): void {
  verifyHeaderOrBearerToken(req, workbenchToken, {
    headerName: WORKBENCH_TOKEN_HEADER,
    ...(daemonToken ? { secondaryBearerToken: daemonToken } : {}),
  });
}

export function sendError(
  response: http.ServerResponse,
  statusCode: number,
  error: unknown,
): void {
  sendHttpError(response, error, statusCode);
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
    }

    response.writeHead(200, headers);
    response.end(body);
  } catch {
    sendError(response, 404, new NotFoundError("Asset not found"));
  }
}
