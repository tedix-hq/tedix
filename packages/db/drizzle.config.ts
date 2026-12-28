import { defineConfig } from "drizzle-kit";

// The D1 migration history is closed: nothing applies it any more and no
// command adds to it. `db:migrate:history-check` still reads it, because older
// test fixtures replay it. It is not compared with `src/schema`, which only
// describes the SQLite stores that remain.
export default defineConfig({
	out: "./drizzle",
	dialect: "sqlite",
	casing: "snake_case",
});
