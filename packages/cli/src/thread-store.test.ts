import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listThreads, resolveThread, setThread } from "./thread-store";

function makeTmpDir(): string {
	const dir = join(
		tmpdir(),
		`tedix-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(dir, { recursive: true });
	return dir;
}

test("same alias is isolated by exact organization and does not adopt old global names", () => {
	const configDir = makeTmpDir();
	setThread("review", "legacy", { configDir });
	const first = { configDir, organizationId: "org-a" };
	const second = { configDir, organizationId: "org-b" };
	expect(resolveThread("review", first)).toBeNull();
	setThread("review", "conversation-a", first);
	setThread("review", "conversation-b", second);
	expect(resolveThread("review", first)).toBe("conversation-a");
	expect(listThreads(second)).toEqual([
		{ name: "review", conversationId: "conversation-b" },
	]);
	expect(listThreads({ configDir })).toEqual([
		{ name: "review", conversationId: "legacy" },
	]);
});

test("a failed write leaves the previous threads.json readable and 0600", () => {
	const configDir = makeTmpDir();
	setThread("review", "first", { configDir });
	// A directory where the temp file goes makes the write fail.
	mkdirSync(join(configDir, `threads.json.${process.pid}.tmp`));
	expect(() => setThread("review", "second", { configDir })).toThrow();
	expect(resolveThread("review", { configDir })).toBe("first");
	expect(statSync(join(configDir, "threads.json")).mode & 0o777).toBe(0o600);
});

test("a successful write leaves only a 0600 threads.json", () => {
	const configDir = makeTmpDir();
	setThread("review", "first", { configDir });
	setThread("review", "second", { configDir });
	expect(resolveThread("review", { configDir })).toBe("second");
	expect(readdirSync(configDir)).toEqual(["threads.json"]);
	expect(statSync(join(configDir, "threads.json")).mode & 0o777).toBe(0o600);
});
