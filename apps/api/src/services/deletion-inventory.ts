import type {
	DeletionInventoryOwner,
	DeletionInventorySource,
	DeletionInventorySourceResult,
} from "@tedix/api-contract/schemas/deletion-inventory";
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
import type { DbQueryClient } from "@tedix/db/query-client";
import type { BaseContext } from "../rpc/orpc";
import {
	identityRoutingInventory,
	logsInventory,
	organizationR2Inventory,
	organizationTediStorage,
	type SourceContents,
	tediDependentsInventory,
	type TediOwner,
	tediStorage,
	workspaceInventory,
} from "./deletion-inventory-sources";
import { deleteObjectWorkspaceDocuments } from "./workspace-document-delete";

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
	const { organizationId } = owner;
	const shared: Sources = {
		"logs-db": () => logsInventory(context.db, owner),
		kv: () => identityRoutingInventory(organizationId),
	};
	if (owner.kind === "tedi") {
		if (tedi?.id !== owner.tediId || tedi.organizationId !== organizationId) {
			throw new Error("The inventory tedi does not match its owner");
		}
		return persistDeletionInventory(ledger, owner, operationId, {
			"tedi-storage": () => tediStorage([tedi]),
			...shared,
			dependents: () => tediDependentsInventory(context.db, tedi),
		});
	}

	return persistDeletionInventory(ledger, owner, operationId, {
		workspaces: () =>
			workspaceInventory(coreQueryDb(context.env), organizationId),
		"tedi-storage": () => organizationTediStorage(context.db, organizationId),
		...shared,
		"organization-r2": () => organizationR2Inventory(organizationId),
	});
}
