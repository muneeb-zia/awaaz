import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db/client.js";

const config = loadConfig();
const database = await openDatabase({ url: config.DATABASE_URL, pgliteDir: ".data/pglite", migrate: true });
await database.close();
console.log(`Migrations applied to ${config.DATABASE_URL ? "PostgreSQL" : ".data/pglite"}`);
