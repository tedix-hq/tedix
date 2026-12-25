import type { DbClient } from "@tedix/db/client";
import type { AppTool } from "@tedix/db/schema";
import { describe, expect, it } from "vite-plus/test";
import { planToolSchemaSyncProjection } from "./tool-schema-sync-plan";
import { runToolSchemaSync } from "./tool-schema-sync";

const TEDIX_ADMIN_APP_ID = "5eed0020-0000-4000-8000-000000000020";

function makeRpcTool(
	overrides: Partial<AppTool> & {
		toolId: string;
		endpoint: string;
	},
): AppTool {
	return {
		...overrides,
		id: overrides.id ?? `tool-${overrides.toolId}`,
		appId: overrides.appId ?? TEDIX_ADMIN_APP_ID,
		toolId: overrides.toolId,
		title: overrides.title ?? overrides.toolId,
		toolTypeId: "rpc",
		inputSchema:
			overrides.inputSchema ??
			({
				type: "object",
				properties: {},
				additionalProperties: false,
			} as AppTool["inputSchema"]),
		outputSchema: overrides.outputSchema ?? null,
		config: {
			transport: "rpc",
			endpoint: overrides.endpoint,
		},
	} as AppTool;
}

/**
 * Minimal store-backed double. Unlike the fake in `tool-schema-sync.test.ts`
 * this one resolves updates and deletes by row identity rather than by call
 * order, because these tests re-run the same sync and assert convergence.
 */
function makeDb(rows: AppTool[]) {
	const store = [...rows];
	const updates: Array<{ id: string; patch: Partial<AppTool> }> = [];
	const inserts: AppTool[] = [];
	const deletes: string[] = [];
	let deleteTarget: string | null = null;

	const db = {
		select: () => ({
			from: () => ({
				where: () => ({
					orderBy: async () => [...store],
					// `getAppByUniqueSlug`, the only `.limit()` read the sync makes.
					limit: async () => [{ id: TEDIX_ADMIN_APP_ID, slug: "tedix" }],
				}),
			}),
		}),
		query: {
			appTools: {
				findFirst: async ({
					where,
				}: {
					where: { id?: string; appId?: string; toolId?: string };
				}) => {
					if (where.id) return store.find((row) => row.id === where.id);
					if (where.appId && where.toolId) {
						return store.find(
							(row) => row.appId === where.appId && row.toolId === where.toolId,
						);
					}
					return undefined;
				},
			},
		},
		insert: () => ({
			values: async (value: AppTool) => {
				inserts.push(value);
				store.push(value);
			},
		}),
		delete: () => ({
			where: async () => {
				if (!deleteTarget) return;
				const index = store.findIndex((row) => row.id === deleteTarget);
				if (index >= 0) {
					deletes.push(deleteTarget);
					store.splice(index, 1);
				}
				deleteTarget = null;
			},
		}),
		update: () => ({
			set: (patch: Partial<AppTool>) => ({
				where: async () => {
					const endpoint = (patch.config as Record<string, unknown> | undefined)
						?.endpoint;
					const index = store.findIndex((candidate) => {
						if (patch.id && candidate.id === patch.id) return true;
						const config = candidate.config as Record<string, unknown> | null;
						return endpoint !== undefined && config?.endpoint === endpoint;
					});
					if (index < 0) return;
					const row = store[index] as AppTool;
					updates.push({ id: row.id, patch });
					store[index] = { ...row, ...patch } as AppTool;
				},
			}),
		}),
	};

	/** `deleteTool` resolves by id; the double needs the id up front. */
	const markDelete = (id: string) => {
		deleteTarget = id;
	};

	return {
		db: db as unknown as DbClient,
		markDelete,
		store,
		updates,
		inserts,
		deletes,
	};
}

describe("batch isolation: a batch never deletes another batch's rows", () => {
	it("projection mode deletes nothing, even with rows for endpoints outside the batch", async () => {
		const plan = planToolSchemaSyncProjection({}, TEDIX_ADMIN_APP_ID);
		const batch = plan.endpoints.slice(0, 3);
		const outside = plan.endpoints.slice(3, 40);
		const { db, store, deletes } = makeDb([
			...batch.map((endpoint) =>
				makeRpcTool({
					toolId: plan.toolIds[endpoint] as string,
					endpoint,
				}),
			),
			...outside.map((endpoint) =>
				makeRpcTool({
					toolId: plan.toolIds[endpoint] as string,
					endpoint,
				}),
			),
			// A row with no contract at all: still not this batch's business.
			makeRpcTool({ toolId: "orphan_tool", endpoint: "ghostRouter/vanished" }),
		]);
		const before = store.length;

		const result = await runToolSchemaSync(db, {
			mode: "projection",
			apply: true,
			endpoints: batch,
			toolIdOverrides: Object.fromEntries(
				batch.map((endpoint) => [endpoint, plan.toolIds[endpoint] as string]),
			),
		});

		expect(result.deleted).toBe(0);
		expect(deletes).toEqual([]);
		expect(store).toHaveLength(before);
		expect(
			result.items.filter(
				(item) => item.status === "deleted" || item.status === "wouldDelete",
			),
		).toEqual([]);
		// And nothing outside the batch was even considered.
		expect(result.total).toBe(batch.length);
		expect(result.items.map((item) => item.endpoint).sort()).toEqual(
			[...batch].sort(),
		);
	});

	it("schema mode prunes only within its own batch, never across batches", async () => {
		const plan = planToolSchemaSyncProjection({}, TEDIX_ADMIN_APP_ID);
		const live = plan.endpoints[0] as string;
		const { db, markDelete, store, deletes } = makeDb([
			makeRpcTool({ toolId: "in_batch_live", endpoint: live }),
			makeRpcTool({ toolId: "in_batch_stale", endpoint: "ghostRouter/gone" }),
			makeRpcTool({
				toolId: "other_batch_stale",
				endpoint: "ghostRouter/alsoGone",
			}),
		]);
		markDelete("tool-in_batch_stale");

		const result = await runToolSchemaSync(db, {
			mode: "schema",
			apply: true,
			pruneStale: true,
			toolIds: ["in_batch_live", "in_batch_stale"],
		});

		expect(result.deleted).toBe(1);
		expect(deletes).toEqual(["tool-in_batch_stale"]);
		// The equally stale row that belongs to another batch survives: pruning is
		// row-local, never a diff of "everything this run did not visit".
		expect(store.map((row) => row.toolId)).toContain("other_batch_stale");
	});
});
