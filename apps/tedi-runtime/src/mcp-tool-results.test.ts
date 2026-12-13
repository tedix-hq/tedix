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

const rejects = async (run: Promise<unknown>, pattern: RegExp) =>
	await assert.rejects(run, pattern);
const assertMiss = async (run: Promise<unknown>) =>
	assert.equal(
		((await run) as { code?: string }).code,
		"retained_result_not_found",
	);

{
	const store = new McpToolResultStore(memoryWorkspace().workspace);
	const retained = await store.retain({ rows: ["needle", "x".repeat(100)] });
	const page = await store.read({
		resultId: retained.resultId,
		query: "needle",
		limit: 30,
	});
	assert.equal((page as { resultId: string }).resultId, retained.resultId);
	assert.equal((page as { found: boolean }).found, true);
	assert.match(JSON.stringify(page), /external_mcp_result/);
}

{
	const first = new McpToolResultStore(memoryWorkspace().workspace);
	const second = new McpToolResultStore(memoryWorkspace().workspace);
	const retained = await first.retain({ secret: "only-first-conversation" });
	const miss = await second.read({ resultId: retained.resultId });
	assert.equal((miss as { code?: string }).code, "retained_result_not_found");
	assert.doesNotMatch(JSON.stringify(miss), /only-first-conversation/);
}

{
	const memory = memoryWorkspace();
	let now = 0;
	const store = new McpToolResultStore(memory.workspace, () => now);
	const retained = await store.retain({ rows: [1] });
	now = 24 * 60 * 60 * 1000;
	await assertMiss(store.read({ resultId: retained.resultId }));
}

{
	const memory = memoryWorkspace();
	let visitedAfterOversize = false;
	const result = {
		body: "x".repeat(1_000_001),
		get afterOversize() {
			visitedAfterOversize = true;
			throw new Error("oversized result should stop before this field");
		},
	};
	await rejects(
		new McpToolResultStore(memory.workspace).retain(result),
		/exceeds retention limit/,
	);
	assert.equal(
		visitedAfterOversize,
		false,
		"oversized result is rejected before later fields are traversed",
	);
	assert.equal(memory.files.size, 0, "oversized result is not retained");
}

{
	const memory = memoryWorkspace();
	memory.files.set(
		".tedix/mcp-results/index.json",
		JSON.stringify([{ id: "../../victim", createdAt: 0, chars: -1 }]),
	);
	await rejects(
		new McpToolResultStore(memory.workspace).retain({ safe: true }),
		/Corrupt MCP result index/,
	);
	assert.equal(memory.files.has("../../victim"), false);
}

{
	const store = new McpToolResultStore(memoryWorkspace().workspace);
	const refs = await Promise.all(
		Array.from({ length: 10 }, (_, index) => store.retain({ index })),
	);
	for (const ref of refs) {
		const page = await store.read({ resultId: ref.resultId });
		assert.equal((page as { resultId: string }).resultId, ref.resultId);
	}
}

{
	const memory = memoryWorkspace();
	let now = 1;
	const store = new McpToolResultStore(memory.workspace, () => now++);
	const refs = [];
	for (let index = 0; index < 21; index++)
		refs.push(await store.retain({ index }));
	await assertMiss(store.read({ resultId: refs[0]!.resultId }));
	const page = await store.read({ resultId: refs[20]!.resultId });
	assert.equal((page as { resultId: string }).resultId, refs[20]!.resultId);
}

{
	const store = new McpToolResultStore(memoryWorkspace().workspace);
	const retained = await store.retain("a😀b");
	const first = (await store.read({
		resultId: retained.resultId,
		offset: 0,
		limit: 12,
	})) as { content: string };
	assert.doesNotMatch(first.content, /�/);
	const found = (await store.read({
		resultId: retained.resultId,
		query: "😀",
		limit: 2,
	})) as { found: true; offset: number; content: string; nextOffset: number };
	assert.equal(found.found, true);
	assert.doesNotMatch(found.content, /�/);
	const low = (await store.read({
		resultId: retained.resultId,
		offset: found.offset + 1,
		limit: 1,
	})) as { content: string; offset: number; nextOffset: number };
	assert.equal(low.offset, found.offset);
	assert.ok(low.nextOffset > found.offset);
	assert.doesNotMatch(low.content, /�/);
	const spaced = await store.read({
		resultId: retained.resultId,
		query: " 😀 ",
		limit: 10,
	});
	assert.equal((spaced as { found: boolean }).found, false);
	assert.equal((spaced as { query: string }).query, " 😀 ");
}
