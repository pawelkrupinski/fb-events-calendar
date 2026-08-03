import { join } from "node:path";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { config, ROOT } from "../config.js";
import { migrate } from "../db.js";
import { startCron, stopCron } from "../cron.js";
import { registerRoutes } from "./routes.js";

async function main(): Promise<void> {
  // Ensure the schema exists before serving (first run with no migrate call).
  migrate();

  const app = Fastify({ logger: true });

  // Serve the calendar SPA from public/ (resolved via ROOT so it works from
  // both `tsx src/...` and compiled `dist/...`).
  await app.register(fastifyStatic, {
    root: join(ROOT, "public"),
    prefix: "/",
  });

  await registerRoutes(app);

  startCron();

  const shutdown = async () => {
    // Stops the schedule, the wake heartbeat, and any queued catch-up scrape.
    stopCron();
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await app.listen({ port: config.PORT, host: config.HOST });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
