import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vite-plus/test";

// Realtime writes these domains under generated query keys. A reader or writer
// on a hand-written key for the same domain renders stale forever, with no
// error, retry or refetch. `scripts/lint-os.ts` rejects such keys only in
// key-shaped positions; it misses an alias like `const k = ["os-outputs", id]`.
const HAND_WRITTEN_KEY =
	/\[\s*["'`]os-(?:home-run-set|home-messages|home-conversations|approvals|outputs?)["'`]/;

// Prose names hand-written keys to explain why they are gone.
const COMMENT_LINE = /^\s*(?:\/\/|\/?\*).*$/gm;

it("keeps realtime domains off hand-written query keys", () => {
	const src = resolve(process.cwd(), "src");
	const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter(
		(path) => /\.tsx?$/.test(path) && !path.includes(".test."),
	);

	// A broken file walk must not pass as "nothing found".
	expect(files).toContain(join("lib", "realtime-cache-patchers.ts"));
	expect(
		files.filter((path) =>
			HAND_WRITTEN_KEY.test(
				readFileSync(join(src, path), "utf8").replace(COMMENT_LINE, ""),
			),
		),
	).toEqual([]);
});
