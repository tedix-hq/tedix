import { getLogStores } from "@tedix/db/log-stores";
import { withDeletionLedger } from "@tedix/db/core-store/deletion-ledger";
import type { DbQueryClient } from "@tedix/db/query-client";
import { listIdentityRoutingCacheKeys } from "@tedix/db/queries/deletion-inventory/identity-routing-cache-keys";
import {
	readOrganizationStorageReceipts,
	readWorkspaceDeletionReceipts,
	recordOrganizationStorageReceipt,
} from "@tedix/db/queries/deletion-inventory/receipts";
import { listOrganizationDeletionSkillRuns } from "@tedix/db/queries/deletion-inventory/sources";
import {
	assertOrganizationStorageDrained,
	beginOrganizationStorageDeletion,
	ORGANIZATION_STORAGE_WRITE_GRACE_MS,
} from "@tedix/db/queries/deletion-inventory/storage-fence";
import {
	deleteOrganizationLogPartition,
	fenceOrganizationLogPartition,
	readLogPartition,
} from "@tedix/db/queries/log-partitions";
import type { OrganizationStorageSource } from "@tedix/db/schema/deletion-inventory";
import type { BaseContext } from "../rpc/orpc";
import {
	deleteOrganizationWorkspaceDocuments,
	inventoryOwnerDeletion,
} from "./deletion-inventory";

/** Caller must authorize the irreversible purge. Ordinary retirement retains memory. */
export function purgeOrganizationStorage(
	context: BaseContext,
	organizationId: string,
) {
	return withDeletionLedger(context.env, (ledger) =>
		purgeWithLedger(context, organizationId, ledger),
	);
}

async function purgeWithLedger(
	context: BaseContext,
	organizationId: string,
	ledger: DbQueryClient,
) {
	const fence = await beginOrganizationStorageDeletion(ledger, organizationId);
	const inventory = await inventoryOwnerDeletion(
		context,
		{ kind: "organization", organizationId },
		fence.operationId,
	);
	if (inventory.sources.some((source) => source.status !== "recorded"))
		throw new Error("Deletion inventory incomplete; retry cleanup");
	const completed = new Set(
		(await readOrganizationStorageReceipts(ledger, organizationId)).map(
			(row) => `${row.source}:${row.target}`,
		),
	);
	const clean = async (
		source: OrganizationStorageSource,
		target: string,
		remove: () => Promise<unknown>,
	) => {
		if (completed.has(`${source}:${target}`)) return;
		await remove();
		await recordOrganizationStorageReceipt(
			ledger,
			organizationId,
			source,
			target,
		);
		completed.add(`${source}:${target}`);
	};
	const runIds = (
		await listOrganizationDeletionSkillRuns(context.db, organizationId)
	).map(({ id }) => id);
	const partitions = new Map<
		string,
		NonNullable<ReturnType<typeof getLogStores>>["partitions"][number]
	>();
	for (const partition of getLogStores(context.db)?.partitions ?? []) {
		const directory = await readLogPartition(partition.db);
		if (!directory) throw new Error("Logs partition has no deletion identity");
		partitions.set(directory.id, partition);
		await fenceOrganizationLogPartition(partition.db, organizationId, runIds);
	}
	for (const source of inventory.sources) {
		for (const target of source.targets) {
			if (
				target.kind === "logs-partition" &&
				!partitions.has(target.partitionId) &&
				!completed.has(`logs-db:${target.partitionId}`)
			) {
				throw new Error(`Missing deletion partition: ${target.partitionId}`);
			}
		}
	}
	// Writers admit from isolate fence checks without a ledger row while short.
	if (
		Date.now() <
		Date.parse(fence.startedAt) + ORGANIZATION_STORAGE_WRITE_GRACE_MS
	)
		throw new Error(
			"Waiting for admitted organization storage writes to finish; retry cleanup after two hours",
		);
	await assertOrganizationStorageDrained(ledger, organizationId);
	for (const target of inventory.sources.flatMap((source) => source.targets)) {
		if (target.kind === "agent-memory") {
			await clean("agent-memory", target.profileName, async () => {
				if (!context.env.AGENT_MEMORY)
					throw new Error("Agent Memory binding unavailable");
				await context.env.AGENT_MEMORY.deleteProfile(target.profileName);
			});
		} else if (target.kind === "r2-prefix") {
			await clean("r2", `${target.binding}:${target.prefix}`, async () => {
				// The API's tedi deliverable binding is the runtime's TEDI_STORAGE namespace.
				const bucket =
					target.binding === "TEDI_STORAGE"
						? context.env.TEDI_R2_BUCKET
						: context.env[target.binding];
				if (!bucket)
					throw new Error(`Missing deletion bucket: ${target.binding}`);
				for (;;) {
					// Re-list the head after deletion: saved listing cursors can skip keys on replay.
					const page = await bucket.list({ prefix: target.prefix, limit: 500 });
					if (!page.objects.length) break;
					await bucket.delete(page.objects.map(({ key }) => key));
				}
			});
		} else if (target.kind === "logs-partition") {
			await clean("logs-db", target.partitionId, async () => {
				const partition = partitions.get(target.partitionId);
				if (!partition)
					throw new Error(`Missing deletion partition: ${target.partitionId}`);
				await deleteOrganizationLogPartition(partition.db, organizationId);
			});
		} else if (target.kind === "identity-routing-kv") {
			await clean("kv", "IDENTITY_ROUTING_KV", async () => {
				const kv = context.env.IDENTITY_ROUTING_KV;
				if (!kv) throw new Error("Identity routing KV binding unavailable");
				// Already past the write grace, which outlasts v1's five-minute TTL
				// and v2's isolate-local read checks. v2 never reads v1 entries.
				for (const { key } of await listIdentityRoutingCacheKeys(
					ledger,
					organizationId,
				))
					await kv.delete(key);
			});
		}
	}
	await deleteOrganizationWorkspaceDocuments(context.env, organizationId);
	const workspaceReceipts = (
		await readWorkspaceDeletionReceipts(ledger, organizationId)
	).map((row) => ({
		organizationId,
		source: "workspace-do" as const,
		target: row.workspaceId,
		completedAt: row.completedAt,
	}));
	return {
		operationId: fence.operationId,
		receipts: [
			...(await readOrganizationStorageReceipts(ledger, organizationId)),
			...workspaceReceipts,
		],
		unresolved: inventory.sources.flatMap((source) => source.unresolved),
	};
}
