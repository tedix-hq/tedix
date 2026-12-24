import assert from "node:assert/strict";
import { tool } from "ai";
import { z } from "zod";
import { ComputerEnvironmentController } from "./computer-environment";
import { createComputerEnvironmentTools } from "./computer-environment-tools";
import { invalidateReadEvidence, readEvidenceKey } from "./read-evidence";

const values = new Map<string, unknown>();
const store = {
	delete: async (key: string) => values.delete(key),
	get: async <T>(key: string) => values.get(key) as T | undefined,
	put: async <T>(key: string, value: T) => {
		values.set(key, value);
	},
};
const unusedActions = {
	open: async () => ({ ok: true }),
	close: async () => ({ ok: true }),
	status: async () => ({ ok: true }),
	files: async () => ({ ok: true }),
	start: async () => ({ ok: true }),
	read: async () => ({ ok: true }),
	wait: async () => ({ ok: true }),
	cancel: async () => ({ ok: true }),
};

const writes: string[] = [];
const native = {
	read: tool({
		inputSchema: z.object({ path: z.string() }),
		execute: async () => ({ content: "file contents" }),
	}),
	write: tool({
		inputSchema: z.object({ path: z.string(), content: z.string() }),
		execute: async ({ path }: { path: string }) => {
			writes.push(path);
			return { ok: true };
		},
	}),
	edit: tool({
		inputSchema: z.object({ path: z.string() }),
		execute: async ({ path }: { path: string }) => {
			writes.push(path);
			return { ok: true };
		},
	}),
};

const controller = new ComputerEnvironmentController(
	store,
	"read-evidence-scope",
	unusedActions,
	async () => {},
);
const tools = createComputerEnvironmentTools(native, controller);

const options = (toolCallId: string) =>
	({ toolCallId, messages: [], context: undefined }) as never;
const call = async (name: "read" | "write" | "edit", path: string) =>
	(await tools[name]!.execute!(
		{ path, content: "next" } as never,
		options(name),
	)) as Record<string, unknown>;

// ── The hole: a write after compaction to a file whose read evidence was
// summarized away must be refused until the model reads the file again.

await call("read", "/workspace/repo/a.ts");
invalidateReadEvidence();
assert.equal(
	(await call("write", "/workspace/repo/a.ts")).ok,
	false,
	"a write after compaction must not run on read evidence that was summarized away",
);
assert.equal(
	(await call("edit", "/workspace/repo/a.ts")).ok,
	false,
	"edit is gated exactly like write",
);

// A file the model never read is not gated: this fix invalidates evidence, it
// does not introduce a blanket read-before-write regime.
assert.equal((await call("write", "/workspace/repo/new.ts")).ok, true);

// A fresh read restores the evidence and the write proceeds.
await call("read", "/workspace/repo/a.ts");
assert.equal((await call("write", "/workspace/repo/a.ts")).ok, true);

// Evidence is scope-keyed: another conversation's read licenses nothing here.
const other = createComputerEnvironmentTools(
	native,
	new ComputerEnvironmentController(
		store,
		"other-scope",
		unusedActions,
		async () => {},
	),
);
invalidateReadEvidence();
await other.read!.execute!(
	{ path: "/workspace/repo/a.ts" } as never,
	options("x"),
);
assert.equal(
	(await call("write", "/workspace/repo/a.ts")).ok,
	false,
	"read evidence never crosses a computer scope",
);

assert.deepEqual(
	writes,
	["/workspace/repo/new.ts", "/workspace/repo/a.ts"],
	"refused writes and edits must never reach the filesystem",
);

// A relative path and its absolute form name the same file. Different keys
// would let a stale write through under the other spelling.
assert.equal(
	readEvidenceKey("/w", "./sub/../a.ts"),
	readEvidenceKey("/w", "/w/a.ts"),
);
