import type {
	DeletionInventoryOwner,
	DeletionInventorySourceResult,
	DeletionInventoryTarget,
} from "@tedix/api-contract/schemas/deletion-inventory";
import { agentMemoryProfileName } from "@tedix/api-contract/utils/agent-memory";
import { D1_RETENTION_TABLES } from "@tedix/db/queries/d1-retention-tables";
import { D1_ARCHIVE_RECEIPT_FAMILY } from "./d1-retention-archive-receipts";
import { agentMemoryOrgProfileName } from "../integrations/cloudflare/agent-memory";
import { createLogPartitionClient, getLogStores } from "@tedix/db/log-stores";
import { readLogPartition } from "@tedix/db/queries/log-partitions";
import { listRowDependents } from "@tedix/db/queries/row-dependents";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { Tedi } from "@tedix/db/schema/tedis";
import type { BaseContext } from "../rpc/orpc";
import { graphFactCopyPrefix } from "./graph-fact-copy-prefix";
import { graphRetrievalEvidenceArchivePrefix } from "./graph-retrieval-evidence-archive";
import {
	tediTenantBehavioralEvalRunArchivePrefix,
	tenantBehavioralEvalRunArchivePrefix,
} from "./tenant-behavioral-eval-archive";
import {
	harnessEvalResultArchivePrefix,
	tediHarnessEvalResultArchivePrefix,
} from "./harness-eval-archive";
import {
	tediTraceBundleArchivePrefix,
	traceBundleArchivePrefix,
} from "./trace-bundle-archive";
import { gadgetCodeArchivePrefix } from "./gadget-code-archive";
import { harnessSubjectTraceBundleArchivePrefix } from "./harness-subject-trace-bundle-archive";
import { organizationWorkspaceDeletionScopes } from "./workspace-document-delete";

export type SourceContents = Pick<DeletionInventorySourceResult, "targets"> &
	Partial<Pick<DeletionInventorySourceResult, "unresolved">>;

export type TediOwner = Pick<
	Tedi,
	"id" | "organizationId" | "isolateAgentId" | "slug" | "retiredAt"
>;

export function tediStorage(tedis: readonly TediOwner[]): SourceContents {
	const targets: DeletionInventoryTarget[] = [];
	const unresolved: NonNullable<SourceContents["unresolved"]> = [];
	if (tedis.length > 0) {
		unresolved.push({
			target: "agent-tedi-do-history",
			reason:
				"The tedi directory identifies the current instance. Prior instances from rebinds need a historical owner record.",
		});
	}
	for (const tedi of tedis) {
		const tediId = tedi.id;
		const instanceName =
			tedi.isolateAgentId ?? (tedi.retiredAt ? null : tedi.slug);
		if (instanceName) {
			targets.push({ kind: "agent-tedi-do", tediId, instanceName });
		} else {
			unresolved.push({
				target: `agent-tedi-do:${tediId}`,
				reason: "No retained runtime instance name.",
			});
		}
		targets.push({
			kind: "agent-memory",
			tediId,
			profileName: agentMemoryProfileName(tedi.organizationId, tediId),
		});
		for (const prefix of [
			`${tediId}/`,
			`tedis/${tediId}/`,
			`orgs/${tedi.organizationId}/tedis/${tediId}/`,
		]) {
			targets.push({
				kind: "r2-prefix",
				binding: "TEDI_STORAGE",
				tediId,
				prefix,
			});
		}
		targets.push({
			kind: "r2-prefix",
			binding: "TEDI_R2_BUCKET",
			tediId,
			prefix: tediTraceBundleArchivePrefix(tedi.organizationId, tediId),
		});
		targets.push({
			kind: "r2-prefix",
			binding: "TEDI_R2_BUCKET",
			tediId,
			prefix: tediHarnessEvalResultArchivePrefix(tedi.organizationId, tediId),
		});
		targets.push({
			kind: "r2-prefix",
			binding: "TEDI_R2_BUCKET",
			tediId,
			prefix: tediTenantBehavioralEvalRunArchivePrefix(
				tedi.organizationId,
				tediId,
			),
		});
	}
	return { targets, unresolved };
}

export async function deletionLogPartitions(context: BaseContext) {
	const partitions = [...(getLogStores(context.db)?.partitions ?? [])];
	for (const [binding, value] of Object.entries(context.env)) {
		if (/^DELETION_LOGS_DB_\d+$/.test(binding))
			partitions.push({
				binding,
				db: createLogPartitionClient(value as D1Database),
			});
	}
	const directory = new Map<string, DbQueryClient>();
	for (const { binding, db } of partitions) {
		const partition = await readLogPartition(db);
		if (!partition)
			throw new Error(`No stable partition ID was reported by ${binding}`);
		if (binding.startsWith("DELETION_") && partition.state !== "sealed")
			throw new Error(
				`Deletion-only binding ${binding} must identify a sealed partition`,
			);
		if (directory.has(partition.id))
			throw new Error(`Duplicate deletion partition: ${partition.id}`);
		directory.set(partition.id, db);
	}
	return directory;
}

export async function logsInventory(
	context: BaseContext,
	owner: DeletionInventoryOwner,
): Promise<SourceContents> {
	const partitionIds = new Set((await deletionLogPartitions(context)).keys());
	const unresolved: NonNullable<SourceContents["unresolved"]> = [];
	if (owner.kind === "organization") {
		// The archive converter emits a marker even for an empty sealed source.
		const prefix = "log-deletion-sources/v1/";
		let cursor: string | undefined;
		do {
			const page = await context.env.TEDI_R2_BUCKET.list({ prefix, cursor });
			for (const { key } of page.objects) {
				const encoded = key.slice(prefix.length);
				const id = decodeURIComponent(encoded);
				if (!id || encodeURIComponent(id) !== encoded)
					throw new Error("Invalid retained logs partition marker");
				if (!partitionIds.has(id)) {
					partitionIds.add(id);
					unresolved.push({
						target: `logs-partition:${id}`,
						reason:
							"Restore access to the retained database before purging organization records.",
					});
				}
			}
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
	}
	if (!partitionIds.size)
		throw new Error("No logs partition is registered on this request");
	if (owner.kind === "tedi") {
		unresolved.push({
			target: "logs-db-indirect-attribution",
			reason:
				"Some log rows have only organization or indirect tedi attribution.",
		});
	}
	return {
		targets: [
			...[...partitionIds].sort().map((partitionId) => ({
				kind: "logs-partition" as const,
				partitionId,
				owner,
			})),
			...(owner.kind === "organization"
				? Object.keys(D1_RETENTION_TABLES).flatMap((table) =>
						["d1-archive", "pg-archive", D1_ARCHIVE_RECEIPT_FAMILY].map(
							(family) => ({
								kind: "r2-prefix" as const,
								binding: "TEDI_R2_BUCKET" as const,
								prefix: `${family}/v1/${table}/${encodeURIComponent(owner.organizationId)}/`,
							}),
						),
					)
				: []),
		],
		unresolved,
	};
}

export async function workspaceInventory(
	db: DbQueryClient,
	organizationId: string,
): Promise<SourceContents> {
	const targets: DeletionInventoryTarget[] = [];
	for await (const { workspaceId } of organizationWorkspaceDeletionScopes(
		db,
		organizationId,
	)) {
		targets.push({ kind: "workspace-do", workspaceId });
	}
	return { targets };
}

export async function organizationTediStorage(
	db: BaseContext["db"],
	organizationId: string,
): Promise<SourceContents> {
	const tedis = await getTedisByOrganization(db, organizationId, {
		includeRetired: true,
	});
	const storage = tediStorage(tedis.sort((a, b) => a.id.localeCompare(b.id)));
	storage.targets.unshift({
		kind: "agent-memory",
		profileName: agentMemoryOrgProfileName(organizationId),
	});
	return storage;
}

export function identityRoutingInventory(
	organizationId: string,
): SourceContents {
	return { targets: [{ kind: "identity-routing-kv", organizationId }] };
}

export async function tediDependentsInventory(
	db: BaseContext["db"],
	tedi: TediOwner,
): Promise<SourceContents> {
	return {
		targets: (
			await listRowDependents(db, {
				kind: "tedi",
				id: tedi.id,
				orgId: tedi.organizationId,
			})
		).map(({ key, blocksArchive }) => ({
			kind: "dependent",
			key,
			blocksArchive,
		})),
	};
}

export function organizationR2Inventory(
	organizationId: string,
): SourceContents {
	return {
		targets: [
			{
				kind: "r2-prefix",
				binding: "TEDI_STORAGE",
				prefix: `orgs/${organizationId}/tedis/`,
			},
			{
				kind: "r2-prefix",
				binding: "TEDI_R2_BUCKET",
				prefix: `home-tool-results/${organizationId}/`,
			},
			{
				kind: "r2-prefix",
				binding: "TEDI_R2_BUCKET",
				prefix: `audit-bodies/v1/${organizationId}/`,
			},
			{
				kind: "r2-prefix",
				binding: "TEDI_R2_BUCKET",
				prefix: traceBundleArchivePrefix(organizationId),
			},
			{
				kind: "r2-prefix",
				binding: "TEDI_R2_BUCKET",
				prefix: harnessSubjectTraceBundleArchivePrefix(organizationId),
			},
			{
				kind: "r2-prefix",
				binding: "TEDI_R2_BUCKET",
				prefix: harnessEvalResultArchivePrefix(organizationId),
			},
			{
				kind: "r2-prefix",
				binding: "TEDI_R2_BUCKET",
				prefix: tenantBehavioralEvalRunArchivePrefix(organizationId),
			},
			{
				kind: "r2-prefix",
				binding: "TEDI_R2_BUCKET",
				prefix: graphRetrievalEvidenceArchivePrefix(organizationId),
			},
			...[
				`os-output-revisions/v1/${organizationId}/`,
				`os-sheet-blocks/v1/${organizationId}/`,
				`os-sheet-blocks/v2/${organizationId}/`,
				`os-output-assets/v1/${organizationId}/`,
				`os-gadget-executions/v1/${encodeURIComponent(organizationId)}/`,
				gadgetCodeArchivePrefix(organizationId),
				`audit-exports/v1/${organizationId}/`,
				graphFactCopyPrefix(organizationId),
			].map((prefix) => ({
				kind: "r2-prefix" as const,
				binding: "R2_BUCKET" as const,
				prefix,
			})),
		],
		unresolved: [
			{
				target: "r2-legacy-and-other-buckets",
				reason:
					"Other object families need a source-owned key or registry before they can be attributed.",
			},
		],
	};
}
