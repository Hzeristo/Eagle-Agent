import type http from "node:http";
import { NotFoundError } from "./http-utils.js";
import type { DaemonRouteDependencies, SubRouteHandler } from "./route-decoders.js";
import { handleBoardAndMemoryRoutes } from "./routes/board-memory-routes.js";
import { handleBotRoutes } from "./routes/bot-routes.js";
import { handleInspectRoutes } from "./routes/inspect-routes.js";
import { handleJobRoutes } from "./routes/job-routes.js";
import { handleSystemRoutes } from "./routes/system-routes.js";

export type { DaemonRouteDependencies } from "./route-decoders.js";

const ROUTE_HANDLERS: readonly SubRouteHandler[] = [
  handleSystemRoutes,
  handleBotRoutes,
  handleJobRoutes,
  handleBoardAndMemoryRoutes,
  handleInspectRoutes,
];

export function createDaemonRouteHandler(
  deps: DaemonRouteDependencies,
): (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
) => Promise<void> {
  return async (req, res, url) => {
    const method = req.method ?? "GET";
    const pathname = url.pathname;

    for (const handler of ROUTE_HANDLERS) {
      if (await handler(deps, req, res, method, pathname, url)) {
        return;
      }
    }

    throw new NotFoundError(`Route not found: ${method} ${pathname}`);
  };
}
