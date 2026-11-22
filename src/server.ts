import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { buildPipelineDeps } from "./container.js";
import { openDatabase } from "./db/client.js";
import { handleMessage } from "./pipeline/handle-message.js";
import { BullJobQueue, InlineQueue, type JobQueue } from "./queue/queue.js";
import { startScheduler } from "./scheduler/scheduler.js";

async function main() {
  const config = loadConfig();
  if (config.NODE_ENV === "production" && (!config.WHATSAPP_APP_SECRET || !config.DATABASE_URL || !config.REDIS_URL)) {
    throw new Error("Production needs WHATSAPP_APP_SECRET, DATABASE_URL and REDIS_URL");
  }

  const database = await openDatabase({ url: config.DATABASE_URL, pgliteDir: ".data/pglite", migrate: true });
  const app = buildApp({
    db: database.db,
    queue: { enqueue: async (id) => queue.enqueue(id), drain: async () => {}, close: async () => {} },
    verifyToken: config.WHATSAPP_VERIFY_TOKEN,
    appSecret: config.WHATSAPP_APP_SECRET,
    logger: true,
  });
  const deps = buildPipelineDeps(config, database.db, app.log);
  const handler = (id: string, final: boolean) => handleMessage(deps, id, final);
  const queue: JobQueue = config.REDIS_URL ? new BullJobQueue(config.REDIS_URL, handler) : new InlineQueue(handler);
  if (!config.REDIS_URL) app.log.warn("REDIS_URL not set — processing messages in-process (development only)");
  if (!config.WHATSAPP_APP_SECRET) app.log.warn("WHATSAPP_APP_SECRET not set — webhook signatures are NOT verified");
  const stopScheduler = config.SCHEDULER_ENABLED ? startScheduler(deps) : () => {};

  const shutdown = async () => {
    app.log.info("shutting down");
    stopScheduler();
    await app.close();
    await queue.close();
    await database.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await app.listen({ port: config.PORT, host: "0.0.0.0" });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
