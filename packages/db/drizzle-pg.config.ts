import { defineConfig } from "drizzle-kit";

// db:migrate:generate diffs the authored src/schema-pg tables against drizzle-pg.
// Generation is offline: no credentials, env files or production target.
export default defineConfig({
	dialect: "postgresql",
	schema: ["./src/schema-pg/core.ts", "./src/schema-pg/runner-policy.ts"],
	out: "./drizzle-pg",
});
