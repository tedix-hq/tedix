import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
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
