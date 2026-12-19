import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { Workspace } from "@cloudflare/computer";
import type { Tool } from "ai";
import { getTediWorkspaceClient } from "../test/workspace-client";
import { createPrivacySafeComputerObserver } from "./computer-observer";
import {
	createTediComputerTools,
	createTediWorkspaceVfs,
	type WorkspaceVfsStorage,
} from "./computer-workspace-vfs";
import { adaptVfsToWorkspaceFs } from "./workspace-fs";
import type { R2IdentityMountSource } from "./workspace-r2-mount";

function makeStorage(): WorkspaceVfsStorage {
	const db = new Database(":memory:");
	return {
		sql: {
			exec: (query: string, ...bindings: unknown[]) => {
				let rows: Record<string, unknown>[] = [];
				try {
					rows =
						(db.query(query).all(...(bindings as never[])) as Record<
							string,
							unknown
						>[]) ?? [];
				} catch (err) {
					if (bindings.length === 0) db.run(query);
					else throw err;
				}
				const snapshot = rows;
				return {
					toArray: () => snapshot,
					one: () => snapshot[0],
					raw: () => snapshot.map((r) => Object.values(r)),
					[Symbol.iterator]() {
						return snapshot[Symbol.iterator]();
					},
				};
			},
		},
		transactionSync<T>(closure: () => T): T {
			db.run("BEGIN");
			try {
				const result = closure();
				db.run("COMMIT");
				return result;
			} catch (error) {
				db.run("ROLLBACK");
				throw error;
			}
		},
	} as unknown as WorkspaceVfsStorage;
}

function mountWorkspace(identityMount: R2IdentityMountSource) {
	return createTediWorkspaceVfs(makeStorage(), { identityMount });
}

function makeBucket(objects: Record<string, string>) {
	return {
		async list({
			prefix = "",
			limit,
		}: { prefix?: string; limit?: number } = {}) {
			return {
				objects: Object.entries(objects)
					.filter(([key]) => key.startsWith(prefix))
					.slice(0, limit)
					.map(([key, text]) => ({ key, size: text.length })),
				truncated: false,
			};
		},
		async get(key: string) {
			const text = objects[key];
			return text === undefined
				? null
				: { body: new Response(text).body!, size: text.length };
		},
	};
}

function executeTool(tool: Tool, input: Record<string, unknown>) {
	// The composed ToolSet erases the individual tools' input types.
	return tool.execute!(input as never, {
		toolCallId: "r2-mount",
		messages: [],
		context: undefined,
	});
}

// A busy identity prefix must still mount only its own canonical files.
{
	const objects: Record<string, string> = {
		"tedi/SOUL.md": "# bounded soul",
		"tedi/MEMORY.md": "- root memory",
		"tedi/memory/MEMORY.md": "- nested memory",
		"tedi/AGENTS.md.backup": "not an identity file",
		"other-tedi/USER.md": "foreign identity",
	};
	for (let i = 0; i < 600; i += 1) {
		objects[`tedi/artifacts/turn-${i}.json`] = "{}";
	}
	const client = await getTediWorkspaceClient(
		mountWorkspace(async () => ({
			bucket: makeBucket(objects),
			prefix: "tedi/",
		})),
	);
	const tools = createTediComputerTools(client);
	assert.match(
		JSON.stringify(
			await executeTool(tools.read!, { path: "/workspace/.r2/SOUL.md" }),
		),
		/# bounded soul/,
	);
	const adapter = adaptVfsToWorkspaceFs(client);
	assert.equal(await adapter.readFile(".r2/MEMORY.md"), "- root memory");
	assert.equal(
		await adapter.readFile(".r2/memory/MEMORY.md"),
		"- nested memory",
	);
	assert.equal(await adapter.readFile(".r2/artifacts/turn-0.json"), null);
	assert.equal(await adapter.readFile(".r2/AGENTS.md.backup"), null);
	assert.equal(await adapter.readFile(".r2/other-tedi/USER.md"), null);
	assert.equal(await adapter.readFile(".r2/USER.md"), null);
	await assert.rejects(() => adapter.writeFile(".r2/SOUL.md", "mutated"), {
		code: "EROFS",
	});

	// Native writes and fuzzy edits must work beside the read-only mount.
	await executeTool(tools.write!, {
		path: "/workspace/edit.txt",
		content: "keep “this” — unchanged  \nconst target\u00a0= 1;\n",
	});
	await executeTool(tools.edit!, {
		path: "/workspace/edit.txt",
		edits: [{ oldText: "const target = 1;", newText: "const target = 2;" }],
	});
	assert.equal(
		await adapter.readFile("edit.txt"),
		"keep “this” — unchanged  \nconst target = 2;\n",
	);
}

// A transient source failure must not poison later workspace access.
{
	let sourceAvailable = false;
	const workspace = mountWorkspace(async () => {
		if (!sourceAvailable) throw new Error("identity source unavailable");
		return {
			bucket: makeBucket({ "retry/SOUL.md": "ready" }),
			prefix: "retry/",
		};
	});
	await assert.rejects(
		getTediWorkspaceClient(workspace),
		/identity source unavailable/,
	);
	sourceAvailable = true;
	const adapter = adaptVfsToWorkspaceFs(
		await getTediWorkspaceClient(workspace),
	);
	assert.equal(await adapter.readFile(".r2/SOUL.md"), "ready");
}

// Native tools and adapter calls share Computer's actual observer surface.
{
	const spans: Array<{ name: string; attributes: Record<string, unknown> }> =
		[];
	const workspace = new Workspace({
		storage: makeStorage(),
		observer: createPrivacySafeComputerObserver({
			async span(name, attributes, run) {
				const recorded = { name, attributes: { ...attributes } };
				spans.push(recorded);
				return run({
					setAttribute(key, value) {
						recorded.attributes[key] = value;
					},
				});
			},
		}),
	});
	const client = await getTediWorkspaceClient(workspace);
	const tools = createTediComputerTools(client);
	await executeTool(tools.write!, {
		path: "/workspace/private-customer.txt",
		content: "private-secret",
	});
	await adaptVfsToWorkspaceFs(client).readFile("private-customer.txt");
	assert.ok(spans.some((span) => span.name === "workspace.fs.writeFile"));
	assert.ok(spans.some((span) => span.name === "workspace.fs.readFile"));
	assert.doesNotMatch(JSON.stringify(spans), /private-customer|private-secret/);
}

// An unbound identity still permits workspace access.
{
	const workspace = adaptVfsToWorkspaceFs(
		await getTediWorkspaceClient(mountWorkspace(async () => null)),
	);
	assert.equal(await workspace.readFile(".r2/SOUL.md"), null);
}
