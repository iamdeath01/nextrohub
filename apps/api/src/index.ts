import { configFromEnv } from "./config.js";
import { buildServer } from "./server.js";

const config = configFromEnv();
const app = await buildServer(config);
await app.listen({ host: process.env.API_HOST ?? "127.0.0.1", port: Number(process.env.PORT ?? config.port) });

const requestedShutdownTimeoutMs = Number(process.env.SHUTDOWN_TIMEOUT_MS ?? 25_000);
const shutdownTimeoutMs = Number.isFinite(requestedShutdownTimeoutMs) && requestedShutdownTimeoutMs > 0 ?
  Math.min(120_000, Math.max(1_000, requestedShutdownTimeoutMs)) : 25_000;
let shuttingDown = false;
const shutdown = (signal: NodeJS.Signals) => {
  if (shuttingDown) {
    console.error(`Repeated ${signal}; forcing API shutdown`);
    process.exit(1);
    return;
  }
  shuttingDown = true;
  const fallback = setTimeout(() => {
    console.error(`API graceful shutdown exceeded ${shutdownTimeoutMs}ms`);
    process.exit(1);
  }, shutdownTimeoutMs);
  void app.close().then(() => {
    clearTimeout(fallback);
    process.exitCode = 0;
  }).catch(() => {
    clearTimeout(fallback);
    console.error("API graceful shutdown failed");
    process.exitCode = 1;
  });
};

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
