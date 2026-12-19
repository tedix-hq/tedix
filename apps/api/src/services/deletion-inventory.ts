import type {
	DeletionInventoryOwner,
	DeletionInventorySource,
	DeletionInventorySourceResult,
	DeletionInventoryTarget,
} from "@tedix/api-contract/schemas/deletion-inventory";
import { agentMemoryProfileName } from "@tedix/api-contract/utils/agent-memory";
import { D1_RETENTION_TABLES } from "@tedix/db/queries/d1-retention";
import { D1_ARCHIVE_RECEIPT_FAMILY } from "./d1-retention-archive-receipts";
import { agentMemoryOrgProfileName } from "../integrations/cloudflare/agent-memory";
import { getLogStores } from "@tedix/db/client";
import { withDeletionLedger } from "@tedix/db/core-store/deletion-ledger";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import {
	readWorkspaceDeletionReceipts,
	recordWorkspaceDeletionReceipt,
} from "@tedix/db/queries/deletion-inventory/receipts";
import {
	readDeletionInventorySources,
	recordDeletionInventorySource,
} from "@tedix/db/queries/deletion-inventory/sources";
import { readLogPartition } from "@tedix/db/queries/log-partitions";
import { listRowDependents } from "@tedix/db/queries/row-dependents";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { Tedi } from "@tedix/db/schema/tedis";
import type { BaseContext } from "../rpc/orpc";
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
import {
	deleteObjectWorkspaceDocuments,
	organizationWorkspaceDeletionScopes,
} from "./workspace-document-delete";

type SourceContents = Pick<DeletionInventorySourceResult, "targets"> &
	Partial<Pick<DeletionInventorySourceResult, "unresolved">>;
type Sources = Partial<
	Record<
		DeletionInventorySource,
		() => Promise<SourceContents> | SourceContents
	>
>;

export async function persistDeletionInventory(
	db: DbQueryClient,
	owner: DeletionInventoryOwner,
	operationId: string,
	sources: Sources,
) {
	const operation = { owner, operationId, version: 1 as const };
	const entries = Object.entries(sources) as [
		DeletionInventorySource,
		NonNullable<Sources[DeletionInventorySource]>,
	][];
	const previous = await readDeletionInventorySources(db, operation);
	const recorded = new Set(
		previous
			.filter((entry) => entry.status === "recorded")
			.map((entry) => entry.source),
	);

	await Promise.all(
		entries.map(async ([source, enumerate]) => {
			if (recorded.has(source)) return;
			let result: DeletionInventorySourceResult;
			try {
				const { targets, unresolved = [] } = await enumerate();
				result = { source, status: "recorded", targets, unresolved };
			} catch {
				result = {
					source,
					status: "retryable",
					targets: [],
					unresolved: [
						{
							target: source,
							reason: "Owner inventory read failed. Retry this operation.",
						},
					],
				};
			}
			await recordDeletionInventorySource(db, operation, result);
		}),
	);

	// Read the committed winner if two requests inventoried the same source.
	const results = await readDeletionInventorySources(db, operation);
	const bySource = new Map(results.map((entry) => [entry.source, entry]));
	const sourcesInOrder = entries.map(([source]) => {
		const entry = bySource.get(source);
		if (!entry) throw new Error("Deletion inventory source was not persisted");
		return entry;
	});
	return {
		...operation,
		status: sourcesInOrder.some((entry) => entry.unresolved.length > 0)
			? ("partial" as const)
			: ("recorded" as const),
		sources: sourcesInOrder,
	};
}

type TediOwner = Pick<
	Tedi,
	"id" | "organizationId" | "isolateAgentId" | "slug" | "retiredAt"
>;

function tediStorage(tedis: readonly TediOwner[]): SourceContents {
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

async function logsInventory(
	db: BaseContext["db"],
	owner: DeletionInventoryOwner,
): Promise<SourceContents> {
	const partitions = getLogStores(db)?.partitions ?? [];
	const partitionIds = new Set<string>();
	const unresolved: NonNullable<SourceContents["unresolved"]> = [];
	if (partitions.length === 0) {
		throw new Error("No live logs partition is registered on this request");
	}
	const directory = await Promise.all(
		partitions.map(async ({ binding, db }) => ({
			binding,
			partition: await readLogPartition(db),
		})),
	);
	for (const { binding, partition } of directory) {
		if (partition) {
			partitionIds.add(partition.id);
		} else {
			throw new Error(`No stable partition ID was reported by ${binding}`);
		}
	}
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

async function workspaceInventory(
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

export function deleteOrganizationWorkspaceDocuments(
	env: BaseContext["env"],
	organizationId: string,
) {
	return withDeletionLedger(env, (ledger) =>
		deleteWorkspaceDocumentsWithLedger(env, organizationId, ledger),
	);
}

async function deleteWorkspaceDocumentsWithLedger(
	env: BaseContext["env"],
	organizationId: string,
	ledger: DbQueryClient,
) {
	const core = coreQueryDb(env);
	// Refresh the directory on retry to pick up workspaces created since an
	// earlier pass. Per-workspace receipts survive the new inventory snapshot.
	const operationId = crypto.randomUUID();
	const {
		sources: [workspaces],
	} = await persistDeletionInventory(
		ledger,
		{ kind: "organization", organizationId },
		operationId,
		{ workspaces: () => workspaceInventory(core, organizationId) },
	);
	if (
		!workspaces ||
		workspaces.status !== "recorded" ||
		workspaces.unresolved.length
	) {
		throw new Error(
			"Workspace deletion inventory is incomplete. Retry retirement.",
		);
	}
	const completed = new Set(
		(await readWorkspaceDeletionReceipts(ledger, organizationId)).map(
			({ workspaceId }) => workspaceId,
		),
	);
	for (const target of workspaces.targets) {
		if (target.kind !== "workspace-do")
			throw new Error("Unexpected workspace deletion target");
		const { workspaceId } = target;
		if (completed.has(workspaceId)) continue;
		await deleteObjectWorkspaceDocuments(
			core,
			{ organizationId, workspaceId },
			env.SKILL_ARTIFACTS,
		);
		await recordWorkspaceDeletionReceipt(ledger, {
			organizationId,
			workspaceId,
			operationId,
			completedAt: new Date().toISOString(),
		});
	}
}

export function inventoryOwnerDeletion(
	context: BaseContext,
	owner: DeletionInventoryOwner,
	operationId: string,
	tedi?: TediOwner,
) {
	// The ledger's store is DELETION_LEDGER_STORE, independent of where the owners are read.
	return withDeletionLedger(context.env, (ledger) =>
		inventoryWithLedger(context, owner, operationId, ledger, tedi),
	);
}

function inventoryWithLedger(
	context: BaseContext,
	owner: DeletionInventoryOwner,
	operationId: string,
	ledger: DbQueryClient,
	tedi?: TediOwner,
) {
	const shared: Sources = {
		"logs-db": () => logsInventory(context.db, owner),
		kv: () => ({
			targets: [
				{ kind: "identity-routing-kv", organizationId: owner.organizationId },
			],
		}),
	};
	if (owner.kind === "tedi") {
		if (
			tedi?.id !== owner.tediId ||
			tedi.organizationId !== owner.organizationId
		) {
			throw new Error("The inventory tedi does not match its owner");
		}
		return persistDeletionInventory(ledger, owner, operationId, {
			"tedi-storage": () => tediStorage([tedi]),
			...shared,
			dependents: async () => ({
				targets: (
					await listRowDependents(context.db, {
						kind: "tedi",
						id: tedi.id,
						orgId: tedi.organizationId,
					})
				).map(({ key, blocksArchive }) => ({
					kind: "dependent",
					key,
					blocksArchive,
				})),
			}),
		});
	}

	const { organizationId } = owner;
	return persistDeletionInventory(ledger, owner, operationId, {
		workspaces: () =>
			workspaceInventory(coreQueryDb(context.env), organizationId),
		"tedi-storage": async () => {
			const tedis = await getTedisByOrganization(context.db, organizationId, {
				includeRetired: true,
			});
			const storage = tediStorage(
				tedis.sort((a, b) => a.id.localeCompare(b.id)),
			);
			storage.targets.unshift({
				kind: "agent-memory",
				profileName: agentMemoryOrgProfileName(organizationId),
			});
			return storage;
		},
		...shared,
		"organization-r2": () => ({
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
		}),
	});
}
