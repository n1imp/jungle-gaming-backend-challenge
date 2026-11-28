import { Client } from "pg";
import { databaseUrl } from "../database-config";

const versions = ["001"] as const;

async function migrate(direction: "up" | "down") {
  const url = databaseUrl("migration");
  if (direction === "down" && (process.argv[3] !== "--disposable" ||
      !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname) ||
      new URL(url).pathname !== "/jungle_imp_002")) {
    throw new Error("Down requires --disposable and the local jungle_imp_002 database");
  }
  const client = new Client({ connectionString: url });
  try {
    await client.connect();
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(7272002)");
    await client.query("CREATE TABLE IF NOT EXISTS jungle.schema_migrations (version text CONSTRAINT pk_schema_migrations PRIMARY KEY)");
    const { rows } = await client.query<{ version: string }>(
      "SELECT version FROM jungle.schema_migrations ORDER BY version",
    );
    if (rows.some((row, index) => row.version !== versions[index])) {
      throw new Error("Unexpected migration history");
    }

    const pending = direction === "up" ? versions.slice(rows.length) : versions.slice(0, rows.length).reverse();
    for (const version of pending) {
      const sql = await Bun.file(new URL(`../migrations/${version}.${direction}.sql`, import.meta.url)).text();
      await client.query(sql);
      await client.query(direction === "up"
        ? "INSERT INTO jungle.schema_migrations (version) VALUES ($1)"
        : "DELETE FROM jungle.schema_migrations WHERE version = $1", [version]);
    }
    await client.query("COMMIT");
    console.log(`Migration ${direction} committed: ${pending.join(", ") || "(none)"}`);
  } finally {
    // Closing before COMMIT rolls back any in-progress DDL.
    await client.end();
  }
}

if (import.meta.main) {
  const direction = process.argv[2];
  if (direction !== "up" && direction !== "down") throw new Error("Expected up or down");
  try {
    await migrate(direction);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : "configuration or migration history";
    console.error(`Migration ${direction} failed (${code})`);
    process.exitCode = 1;
  }
}
