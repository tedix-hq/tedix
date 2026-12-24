import assert from "node:assert/strict";
import { McpToolResultStore } from "./mcp-tool-results";

function memoryWorkspace() {
	const files = new Map<string, string>();
	return {
		files,
		workspace: {
			readFile: async (path: string) => files.get(path) ?? null,
			writeFile: async (path: string, content: string) =>
				void files.set(path, content),
			deleteFile: async (path: string) => files.delete(path),
			diffContent: async () => "",
		},
	};
}

type Page = { content: string; offset: number; nextOffset: number | null };

const assertMiss = async (run: Promise<unknown>) =>
	assert.equal(
		((await run) as { code?: string }).code,
		"retained_result_not_found",
	);

{
	const store = new McpToolResultStore(memoryWorkspace().workspace);
	const retained = await store.retain({ rows: ["x".repeat(100), "needle"] });
	const page = (await store.read({
		resultId: retained.resultId,
		query: "needle",
		limit: 30,
	})) as Page;
	assert.match(page.content, /needle/);
	assert.match(page.content, /external_mcp_result/);
}

{
	const first = new McpToolResultStore(memoryWorkspace().workspace);
	const second = new McpToolResultStore(memoryWorkspace().workspace);
	const retained = await first.retain({ secret: "only-first-conversation" });
	await assertMiss(second.read({ resultId: retained.resultId }));
}

{
	let now = 0;
	const store = new McpToolResultStore(memoryWorkspace().workspace, () => now);
	const retained = await store.retain({ rows: [1] });
	now = 24 * 60 * 60 * 1000;
	await assertMiss(store.read({ resultId: retained.resultId }));
}

{
	const memory = memoryWorkspace();
	const result = {
		body: "x".repeat(1_000_001),
		get afterOversize() {
			throw new Error("oversized result should stop before this field");
		},
	};
	await assert.rejects(
		new McpToolResultStore(memory.workspace).retain(result),
		/exceeds retention limit/,
	);
	assert.equal(memory.files.size, 0, "oversized result is not retained");
}

{
	// Only the ID is invalid: an expired entry's ID becomes a deletion path.
	const memory = memoryWorkspace();
	memory.files.set(
		".tedix/mcp-results/index.json",
		JSON.stringify([{ id: "../../victim", createdAt: 0, chars: 1 }]),
	);
	await assert.rejects(
		new McpToolResultStore(memory.workspace).retain({ safe: true }),
		/Corrupt MCP result index/,
	);
}

{
	// Assert content, not resultId: a miss echoes the requested resultId.
	const store = new McpToolResultStore(memoryWorkspace().workspace);
	const refs = await Promise.all(
		Array.from({ length: 10 }, (_, index) => store.retain({ index })),
	);
	for (const [index, ref] of refs.entries()) {
		const page = (await store.read({ resultId: ref.resultId })) as Page;
		assert.ok(page.content?.includes(`{"index":${index}}`));
	}
}

{
	const store = new McpToolResultStore(memoryWorkspace().workspace);
	const refs = [];
	for (let index = 0; index < 21; index++)
		refs.push(await store.retain({ index }));
	await assertMiss(store.read({ resultId: refs[0]!.resultId }));
	for (const index of [1, 20]) {
		const page = (await store.read({
			resultId: refs[index]!.resultId,
		})) as Page;
		assert.ok(page.content?.includes(`{"index":${index}}`));
	}
}

{
	// Pages must keep the emoji whole and move past it, or paging loops.
	const store = new McpToolResultStore(memoryWorkspace().workspace);
	const { resultId } = await store.retain("a😀b");
	const emoji = '{"value":"a'.length;
	for (const [offset, limit] of [
		[0, emoji + 1],
		[emoji + 1, 1],
	]) {
		const page = (await store.read({ resultId, offset, limit })) as Page;
		assert.match(page.content, /😀/u);
		assert.equal(page.nextOffset, emoji + 2);
	}
}
