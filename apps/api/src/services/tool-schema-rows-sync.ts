import type {
	ToolSchemaSyncInput,
	ToolSchemaSyncResult,
} from "@tedix/api-contract/contracts/tool-schema-sync";
import { resolveContractEndpoint } from "@tedix/api-contract/utils/contract-routers";
import type { DbClient } from "@tedix/db/client";
import { deleteTool } from "@tedix/db/queries/tools/app-tools";
import {
	listToolsForSchemaSync,
	listToolsForSchemaSyncScoped,
	refreshToolSchemaProvenance,
	updateToolSchemaProjection,
} from "@tedix/db/queries/tools/schema-sync";
import { toJsonRecord } from "@tedix/db/utils/json";
import { failedWriteMessage } from "./tool-projection-sync";
import { asRpcEndpoint, targetColumns } from "./tool-schema-projection";
import { diffToolSchemaRow } from "./tool-schema-row-diff";

export async function runToolSchemaRowSync(
	db: DbClient,
	options: ToolSchemaSyncInput,
	appId: string,
	mode: ToolSchemaSyncResult["mode"],
	source: ToolSchemaSyncResult["source"],
	target: NonNullable<ToolSchemaSyncInput["target"]>,
	apply: boolean,
): Promise<ToolSchemaSyncResult> {
	const pruneStale = options.pruneStale ?? true;
	const columns = targetColumns(target);
	const onlyToolIds = options.toolIds ? new Set(options.toolIds) : null;

	// Schema mode batches over stored tool ids, so the same scoping rule applies:
	// only the batch's rows are read, and every row outside the batch is
	// untouched — including by `pruneStale`, which can only delete a row it read.
	const rows = options.toolIds?.length
		? await listToolsForSchemaSyncScoped(db, appId, {
				toolIds: options.toolIds,
			})
		: await listToolsForSchemaSync(db, appId);

	const rpcTools = rows.filter((tool) => {
		if (onlyToolIds && !onlyToolIds.has(tool.toolId)) return false;
		const endpoint = asRpcEndpoint(tool);
		if (!endpoint) return false;
		if (!options.router) return true;
		return resolveContractEndpoint(endpoint)?.router === options.router;
	});

	const items: ToolSchemaSyncResult["items"] = [];
	let planned = 0;
	const created = 0;
	let updated = 0;
	let deleted = 0;
	let inSync = 0;
	let skipped = 0;
	let failed = 0;
	// Rows whose regenerated content matched the stored row but whose sync
	// bookkeeping is stale. They are reported `inSync` (nothing the sync owns
	// changed, so `updatedAt` must not move and tools/list_changed must not
	// fire) and refreshed in one batched round trip after the loop.
	const provenanceTouchIds: string[] = [];
	const provenanceCertify: Array<{
		id: string;
		schemaSourceRef: string;
		schemaSourceHash: string;
	}> = [];
	const provenanceItems: ToolSchemaSyncResult["items"] = [];

	for (const tool of rpcTools) {
		const endpoint = asRpcEndpoint(tool);
		if (!endpoint) continue;

		const lookup = resolveContractEndpoint(endpoint);
		if (!lookup) {
			if (!pruneStale) {
				skipped++;
				items.push({
					toolUuid: tool.id,
					toolId: tool.toolId,
					endpoint,
					status: "noContract",
					changed: [],
					message: "No matching oRPC contract endpoint",
				});
				continue;
			}

			planned++;
			if (options.limit !== undefined && planned > options.limit) {
				planned--;
				skipped++;
				items.push({
					toolUuid: tool.id,
					toolId: tool.toolId,
					endpoint,
					status: "skipped",
					changed: [],
					message: "Limit reached",
				});
				continue;
			}

			if (!apply) {
				items.push({
					toolUuid: tool.id,
					toolId: tool.toolId,
					endpoint,
					status: "wouldDelete",
					changed: [],
					message: "No matching oRPC contract endpoint",
				});
				continue;
			}

			try {
				await deleteTool(db, tool.id);
				deleted++;
				items.push({
					toolUuid: tool.id,
					toolId: tool.toolId,
					endpoint,
					status: "deleted",
					changed: [],
					message: "No matching oRPC contract endpoint",
				});
			} catch (error) {
				failed++;
				items.push({
					toolUuid: tool.id,
					toolId: tool.toolId,
					endpoint,
					status: "failed",
					changed: [],
					message: failedWriteMessage(error),
				});
			}
			continue;
		}
		const diff = await diffToolSchemaRow(tool, endpoint, lookup, columns);
		if (!diff.ok) {
			skipped++;
			items.push({
				toolUuid: tool.id,
				toolId: tool.toolId,
				endpoint,
				status: "converterUnsupported",
				changed: [],
				message: diff.message,
			});
			continue;
		}

		const {
			changed,
			patch,
			config,
			schemaSourceHash,
			provenanceMatches,
			provenanceStale,
		} = diff;

		if (changed.length === 0) {
			inSync++;
			items.push({
				toolUuid: tool.id,
				toolId: tool.toolId,
				endpoint,
				status: "inSync",
				changed: [],
			});
			continue;
		}

		if (changed.length === 1 && provenanceStale) {
			// Bookkeeping only: the schemas and config regenerated identically, so
			// the row is in sync. Rewriting it in full (and bumping updatedAt) is
			// what made every post-deploy reconcile rewrite the whole surface.
			inSync++;
			const item: ToolSchemaSyncResult["items"][number] = {
				toolUuid: tool.id,
				toolId: tool.toolId,
				endpoint,
				status: "inSync",
				changed,
			};
			items.push(item);
			if (apply) {
				if (provenanceMatches) provenanceTouchIds.push(tool.id);
				else {
					provenanceCertify.push({
						id: tool.id,
						schemaSourceRef: endpoint,
						schemaSourceHash,
					});
				}
				provenanceItems.push(item);
			}
			continue;
		}

		planned++;
		if (options.limit !== undefined && planned > options.limit) {
			planned--;
			skipped++;
			items.push({
				toolUuid: tool.id,
				toolId: tool.toolId,
				endpoint,
				status: "skipped",
				changed,
				message: "Limit reached",
			});
			continue;
		}

		if (!apply) {
			items.push({
				toolUuid: tool.id,
				toolId: tool.toolId,
				endpoint,
				status: "wouldUpdate",
				changed,
			});
			continue;
		}

		try {
			const now = new Date().toISOString();
			await updateToolSchemaProjection(db, {
				toolId: tool.id,
				patch: { ...patch, schemaSourceRef: endpoint },
				config: config === undefined ? undefined : toJsonRecord(config),
				schemaSourceHash,
				now,
			});

			updated++;
			items.push({
				toolUuid: tool.id,
				toolId: tool.toolId,
				endpoint,
				status: "updated",
				changed,
			});
		} catch (error) {
			failed++;
			items.push({
				toolUuid: tool.id,
				toolId: tool.toolId,
				endpoint,
				status: "failed",
				changed,
				message: failedWriteMessage(error),
			});
		}
	}

	if (provenanceItems.length > 0) {
		try {
			await refreshToolSchemaProvenance(db, {
				touchIds: provenanceTouchIds,
				certify: provenanceCertify,
				now: new Date().toISOString(),
			});
		} catch (error) {
			const message = failedWriteMessage(error);
			for (const item of provenanceItems) {
				item.status = "failed";
				item.message = message;
			}
			inSync -= provenanceItems.length;
			failed += provenanceItems.length;
		}
	}

	const result: ToolSchemaSyncResult = {
		appId,
		mode,
		source,
		target,
		apply,
		total: rpcTools.length,
		planned,
		created,
		updated,
		deleted,
		inSync,
		skipped,
		failed,
		items,
	};
	return result;
}
