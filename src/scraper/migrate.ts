import { migrate } from "../db.js";
import { config } from "../config.js";

migrate();
console.log(`✓ Schema ready at ${config.dbPath}`);
