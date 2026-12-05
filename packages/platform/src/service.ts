import type { Express } from "express";
import type { Server } from "node:http";

/**
 * Starts an HTTP service and wires graceful shutdown. Binding to 0.0.0.0 keeps
 * the same image usable locally and inside Docker.
 */
export function startService(input: {
  name: string;
  app: Express;
  port: number;
  close: () => Promise<void>;
}): Server {
  const server = input.app.listen(input.port, "0.0.0.0", () => {
    console.log(`[${input.name}] listening on http://0.0.0.0:${input.port}`);
  });
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`[${input.name}] received ${signal}, shutting down`);
    server.close(() => {
      void input
        .close()
        .catch((error) => {
          console.error(`[${input.name}] shutdown error`, error);
        })
        .finally(() => {
          process.exit(0);
        });
    });
    setTimeout(() => process.exit(1), 15_000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  return server;
}
