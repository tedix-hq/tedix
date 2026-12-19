import { eq } from "drizzle-orm";
import { noteWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { projects } from "../../schema/projects";
import {
	type NewWorkItemSource,
	type WorkItemSource,
	workItemSources,
} from "../../schema/work-item-sources";
import { workItems } from "../../schema/work-items";
import { findSource } from "./reads";
import { type AttachSourceInput, WorkItemSourceError } from "./types";

/**
 * Validate the polymorphic owner. `work_item_sources.workItemId` carries no FK
 * (adding one would force a destructive recreate of the pre-existing
 * `work_items` table), so existence and org are checked here — the same
 * query-layer pattern `work_items.parentWorkItemId` already uses.
 */
async function assertOwner(
	db: DbQueryClient,
	params: {
		orgId: string;
		projectId?: string | null;
		workItemId?: string | null;
	},
): Promise<void> {
	const projectId = params.projectId?.trim() || null;
	const workItemId = params.workItemId?.trim() || null;
	if (!projectId && !workItemId) {
		throw new WorkItemSourceError(
			"A source must attach to a project, a work item, or both.",
			"no_owner",
		);
	}
	if (projectId) {
		const [row] = await db
			.select({ orgId: projects.orgId })
			.from(projects)
			.where(eq(projects.id, projectId))
			.limit(1);
		if (!row) {
			throw new WorkItemSourceError(
				`Project ${projectId} does not exist.`,
				"owner_not_found",
			);
		}
		if (row.orgId !== params.orgId) {
			throw new WorkItemSourceError(
				`Project ${projectId} belongs to another org.`,
				"owner_wrong_org",
			);
		}
	}
	if (workItemId) {
		const [row] = await db
			.select({ orgId: workItems.orgId })
			.from(workItems)
			.where(eq(workItems.id, workItemId))
			.limit(1);
		if (!row) {
			throw new WorkItemSourceError(
				`Work item ${workItemId} does not exist.`,
				"owner_not_found",
			);
		}
		if (row.orgId !== params.orgId) {
			throw new WorkItemSourceError(
				`Work item ${workItemId} belongs to another org.`,
				"owner_wrong_org",
			);
		}
	}
}

/**
 * Idempotent attach. Re-attaching the same source is the normal case — the
 * digest re-runs three times a week — so this is an upsert keyed on
 * (org, provider, externalId, owner).
 * The source content stays upstream; only the reference and hash are stored.
 *
 * Hash transitions are the point: an unchanged hash only refreshes
 * `lastCheckedAt`; a moved hash sets `state='changed'` and stamps
 * `lastChangedAt`. Re-attaching a tombstoned source revives it, because the
 * source reappearing upstream is exactly the evidence that the tombstone was
 * premature.
 */
export async function attachWorkItemSource(
	db: DbQueryClient,
	input: AttachSourceInput,
): Promise<WorkItemSource> {
	await assertOwner(db, input);

	const projectId = input.projectId?.trim() || null;
	const workItemId = input.workItemId?.trim() || null;

	const lookup = {
		orgId: input.orgId,
		provider: input.provider,
		externalId: input.externalId,
		projectId,
		workItemId,
	};
	let existing = await findSource(db, lookup);

	if (!existing) {
		const values: NewWorkItemSource = {
			id: input.id,
			orgId: input.orgId,
			projectId,
			workItemId,
			provider: input.provider,
			externalId: input.externalId,
			kind: input.kind ?? "other",
			externalUrl: input.externalUrl ?? null,
			title: input.title ?? null,
			contentHash: input.contentHash ?? null,
			state: "current",
			lastCheckedAt: input.contentHash ? input.now : null,
			attributedTo: input.attributedTo ?? null,
			metadata: (input.metadata ?? {}) as NewWorkItemSource["metadata"],
			createdAt: input.now,
			updatedAt: input.now,
		};
		// A concurrent attach can insert between the read above and this write;
		// the partial unique indexes make that insert a no-op, and we fall through
		// to the update path on the row that won.
		const [inserted] = await db
			.insert(workItemSources)
			.values(values)
			.onConflictDoNothing()
			.returning();
		if (inserted) {
			noteWorkItemChange(input.orgId, workItemId);
			return inserted;
		}
		existing = await findSource(db, lookup);
		if (!existing) {
			throw new Error(
				`Work item source ${input.provider}:${input.externalId} conflicted on insert but could not be read back.`,
			);
		}
	}

	const hashMoved =
		input.contentHash != null &&
		existing.contentHash != null &&
		input.contentHash !== existing.contentHash;

	const [row] = await db
		.update(workItemSources)
		.set({
			kind: input.kind ?? existing.kind,
			externalUrl: input.externalUrl ?? existing.externalUrl,
			title: input.title ?? existing.title,
			contentHash: input.contentHash ?? existing.contentHash,
			state: hashMoved ? "changed" : "current",
			lastCheckedAt: input.now,
			lastChangedAt: hashMoved ? input.now : existing.lastChangedAt,
			// Reappearing upstream clears the tombstone clock in both directions.
			missingSinceAt: null,
			tombstonedAt: null,
			metadata: (input.metadata ??
				existing.metadata) as NewWorkItemSource["metadata"],
			updatedAt: input.now,
		})
		.where(eq(workItemSources.id, existing.id))
		.returning();
	noteWorkItemChange(input.orgId, workItemId);
	return row!;
}
