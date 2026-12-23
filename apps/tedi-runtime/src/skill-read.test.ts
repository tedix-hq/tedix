import assert from "node:assert/strict";
import { asSchema } from "ai";
import type { SkillForMcpEntry } from "./brain/platform-client-skills";
import { createSkillReadTool } from "./skill-read";

const id = "5eed0031-0000-4000-8000-000000000031";
const entry: SkillForMcpEntry = {
	id,
	slug: "review",
	title: "Review",
	summary: "Independent review",
	content: "# Review\nRead the proposal.",
	lifecycleState: "active",
	tags: ["review"],
	domain: "engineering",
	files: { "reference.md": "private contents" },
};
const reads: Array<{ id?: string; slug?: string }> = [];
let writes = 0;
let answer: SkillForMcpEntry | null = entry;
let failure: unknown;
const platform = {
	getSkillForMcp: async (input: { id?: string; slug?: string }) => {
		reads.push(input);
		if (failure !== undefined) throw failure;
		return { entry: answer };
	},
	skillUsage: () => {
		writes++;
		throw new Error("A lookup must never stamp usage");
	},
};
const reader = createSkillReadTool(() => platform);
const options = { toolCallId: "read-1", messages: [], context: {} };
async function execute(input: { id?: string; slug?: string }, tool = reader) {
	return (await tool.execute!(input, options)) as Record<string, unknown>;
}

assert.deepEqual(await execute({ id, slug: "review" }), {
	ok: true,
	id,
	slug: "review",
	title: entry.title,
	summary: entry.summary,
	content: entry.content,
	lifecycleState: "active",
	tags: ["review"],
	domain: "engineering",
	files: ["reference.md"],
});
answer = null;
const missing = await execute({ id });
assert.equal(missing.ok, false);
assert.ok(String(missing.error).includes(id));
assert.deepEqual(reads, [{ slug: "review" }, { id }]);
answer = { id, title: "Minimal" };
assert.deepEqual(await execute({ slug: "fallback" }), {
	ok: true,
	id,
	slug: "fallback",
	title: "Minimal",
	summary: null,
	content: null,
	lifecycleState: null,
	tags: [],
	domain: null,
	files: [],
});
const secret = "synthetic".repeat(4);
const sensitiveError = new Error(`Bearer ${secret} ${"x".repeat(2000)}`);
function assertSafeFailure(result: Record<string, unknown>) {
	assert.equal(result.ok, false);
	assert.ok(typeof result.error === "string" && result.error.length > 0);
	assert.ok(!result.error.includes(secret));
	assert.ok(result.error.length <= 1014);
}
failure = sensitiveError;
assertSafeFailure(await execute({ id }));
failure = {
	toString() {
		throw new Error("unprintable");
	},
};
const unprintable = await execute({ id });
assert.equal(unprintable.ok, false);
assert.ok(
	typeof unprintable.error === "string" && unprintable.error.length > 0,
);
assert.equal(writes, 0, "skill reads must never record usage");

for (const asynchronous of [false, true]) {
	let acquisitions = 0;
	const acquisition = createSkillReadTool(() => {
		acquisitions++;
		if (acquisitions === 1) {
			if (asynchronous) return Promise.reject(sensitiveError);
			throw sensitiveError;
		}
		return { getSkillForMcp: async () => ({ entry }) };
	});
	assertSafeFailure(await execute({ id }, acquisition));
	assert.equal((await execute({ id }, acquisition)).content, entry.content);
}

let acquisitions = 0;
const absent = createSkillReadTool(() => {
	acquisitions++;
	return null;
});
assert.equal((await execute({}, absent)).ok, false);
assert.equal(acquisitions, 0, "missing selectors must not acquire a client");
assert.equal((await execute({ id }, absent)).ok, false);
assert.equal(acquisitions, 1);
const schema = asSchema(reader.inputSchema);
assert.equal((await schema.validate!({ id: "not-a-uuid" })).success, false);
assert.equal(
	(await schema.validate!({ slug: "x".repeat(201) })).success,
	false,
);
assert.equal((await schema.validate!({ id })).success, true);
