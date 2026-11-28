export function databaseUrl(role: "migration" | "runtime", env = process.env): string {
  const name = role === "migration" ? "JUNGLE_DB_MIGRATION_URL" : "JUNGLE_DB_RUNTIME_URL";
  const value = env[name];
  let url: URL;
  try {
    url = new URL(value ?? "");
  } catch {
    throw new Error(`Set ${name} to a PostgreSQL connection URL`);
  }
  const username = role === "migration" ? "jungle_migrator" : "jungle_runtime";
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.username !== username || !url.password || !url.hostname) {
    throw new Error(`${name} must use the distinct ${role} login and password`);
  }
  return url.toString();
}
