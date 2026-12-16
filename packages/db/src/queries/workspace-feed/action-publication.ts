import {
	WorkspaceActionSchema,
	type WorkspaceChangeInput,
} from "@tedix/api-contract/schemas/workspace-feed";
import { and, eq, inArray } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { chunkForBoundParams } from "../../utils/batch";
import {
	workspaceActivity as d1WorkspaceActivity,
	workspaceFeedLedger as d1WorkspaceFeedLedger,
} from "../../schema/workspace-feed";
import { appendWorkspaceFeedLedger, listWorkspaceFeedLedger } from "./ledger";
import {
	applyWorkspaceChangeEvents,
	getWorkspaceFeedCursor,
} from "./projection";

/** The workspace serializes publication; the source record id survives a lost reply. */
export async function publishWorkspaceAction(
	db: DbQueryClient,
	input: WorkspaceChangeInput,
): Promise<void> {
	const workspaceActivity = coreTable(db, d1WorkspaceActivity);
	const workspaceFeedLedger = coreTable(db, d1WorkspaceFeedLedger);
	if (input.kind !== "run" || !input.summary?.action)
		throw new Error("Workspace action metadata required");
	WorkspaceActionSchema.parse(input.summary.action);
	const [existing] = await db
		.select()
		.from(workspaceFeedLedger)
		.where(
			and(
				eq(workspaceFeedLedger.organizationId, input.organizationId),
				eq(workspaceFeedLedger.workspaceId, input.workspaceId),
				eq(workspaceFeedLedger.kind, "run"),
				eq(workspaceFeedLedger.changeRecordId, input.changeRecordId),
			),
		)
		.limit(1);
	const target =
		existing?.seq ?? (await appendWorkspaceFeedLedger(db, input)).seq;
	let cursor = await getWorkspaceFeedCursor(db, input);
	while (cursor < target) {
		const page = await listWorkspaceFeedLedger(db, {
			organizationId: input.organizationId,
			workspaceId: input.workspaceId,
			fromSeq: cursor + 1,
			limit: 100,
		});
		const applied = await applyWorkspaceChangeEvents(db, page);
		if (applied.lastSeq <= cursor)
			throw new Error("Workspace action projection did not advance");
		cursor = applied.lastSeq;
	}
	// A source replay also repairs a pruned action below the cursor without replaying chat counters.
	if (existing)
		await db
			.insert(workspaceActivity)
			.values({
				id: existing.id,
				organizationId: existing.organizationId,
				workspaceId: existing.workspaceId,
				seq: existing.seq,
				kind: existing.kind,
				entityId: existing.entityId,
				revision: existing.revision,
				actorKind: existing.actorKind,
				actorId: existing.actorId,
				changeRecordId: existing.changeRecordId,
				occurredAt: existing.at,
				appliedAt: new Date().toISOString(),
			})
			.onConflictDoNothing({ target: workspaceActivity.id });
}

/** D1 binds at most 100 parameters; the fixed scope filters use four. */
export const WORKSPACE_ACTION_PROJECTION_CHUNK = 90;

/** Returns the change record ids that already have a projected workspace action. */
export async function listProjectedWorkspaceActionIds(
	db: DbQueryClient,
	params: {
		organizationId: string;
		workspaceId: string;
		changeRecordIds: readonly string[];
	},
): Promise<Set<string>> {
	const workspaceActivity = coreTable(db, d1WorkspaceActivity);
	const workspaceFeedLedger = coreTable(db, d1WorkspaceFeedLedger);
	const projected = new Set<string>();
	for (const ids of chunkForBoundParams(
		[...new Set(params.changeRecordIds)],
		WORKSPACE_ACTION_PROJECTION_CHUNK,
	)) {
		const rows = await db
			.selectDistinct({ changeRecordId: workspaceFeedLedger.changeRecordId })
			.from(workspaceActivity)
			.innerJoin(
				workspaceFeedLedger,
				and(
					eq(workspaceFeedLedger.id, workspaceActivity.id),
					eq(workspaceFeedLedger.workspaceId, workspaceActivity.workspaceId),
					eq(
						workspaceFeedLedger.organizationId,
						workspaceActivity.organizationId,
					),
					eq(
						workspaceFeedLedger.changeRecordId,
						workspaceActivity.changeRecordId,
					),
				),
			)
			.where(
				and(
					// The ledger's workspace/change index serves the id list.
					eq(workspaceFeedLedger.organizationId, params.organizationId),
					eq(workspaceFeedLedger.workspaceId, params.workspaceId),
					inArray(workspaceFeedLedger.changeRecordId, ids),
					eq(workspaceActivity.kind, "run"),
				),
			);
		for (const row of rows) projected.add(row.changeRecordId);
	}
	return projected;
}
