/**
 * Org-level recent activity, read from the workspace change projection.
 * Nothing here lists a workspace object.
 */

import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import {
	type WorkspaceActivityItem,
	WorkspaceChangeSummarySchema,
	workspaceIdOfFeedScope,
} from "@tedix/api-contract/schemas/workspace-feed";
import {
	listWorkspaceActivity,
	listWorkspaceActivitySources,
	listWorkspaceOutputIndexCurrentAccess,
	listWorkspaceOutputIndexRevisionAccess,
	type WorkspaceActivityCursor,
} from "@tedix/db/queries/workspace-feed/read";
import { getMembersByAnyUserId } from "@tedix/db/queries/member-reads";
import type { WorkspaceActivityRow } from "@tedix/db/schema/workspace-feed";
import { withOrg } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { resolveOsWorkspaceContentViewer } from "../../services/os-workspace-visibility";
import {
	authorizeDerivedOutputSources,
	parseDerivedAccessEnvelope,
} from "../../services/os-derived-resource-access";
import { queryDb } from "./workspace-request-context";

const os = implement(osWorkspacesContract).$context<BaseContext>();
const readOs = os
	.use(withAuth)
	.use(osAudit(OS_WORKSPACES_AUDIT))
	.use(AUTHZ.osRead);

/** Records one request examines at least before it returns an empty page. */
const ACTIVITY_SCAN_MINIMUM = 20;
/** Distinct source resources one request checks access to. */
const ACTIVITY_SOURCE_LIMIT = 50;

function encodeCursor(row: WorkspaceActivityRow): string {
	return JSON.stringify({
		occurredAt: row.occurredAt,
		seq: row.seq,
		id: row.id,
	});
}

function decodeCursor(
	value: string | undefined,
): WorkspaceActivityCursor | undefined {
	if (!value) return undefined;
	try {
		const parsed = JSON.parse(value);
		if (
			typeof parsed.occurredAt === "string" &&
			Number.isSafeInteger(parsed.seq) &&
			parsed.seq > 0 &&
			typeof parsed.id === "string"
		)
			return parsed;
	} catch {
		return undefined;
	}
	return undefined;
}

export function mapWorkspaceActivityRow(
	row: WorkspaceActivityRow,
): WorkspaceActivityItem {
	return {
		id: row.id,
		workspaceId: workspaceIdOfFeedScope(row.workspaceId),
		seq: row.seq,
		kind: row.kind,
		entityId: row.entityId,
		revision: row.revision,
		actor: { kind: row.actorKind, id: row.actorId },
		changeRecordId: row.changeRecordId,
		title: row.title,
		summary: row.summary,
		occurredAt: row.occurredAt,
	};
}

function parseSummary(source: string | undefined) {
	if (source === undefined) return null;
	try {
		return WorkspaceChangeSummarySchema.parse(JSON.parse(source));
	} catch {
		return null;
	}
}

/**
 * Whether the caller may use every source of an access envelope. Files made
 * from the same sources share one answer within a request; null means the
 * request has no checks left.
 */
function sourceAccess(context: BaseContext, organizationId: string) {
	let left = ACTIVITY_SOURCE_LIMIT;
	const known = new Map<string, boolean>();
	return async (envelopes: readonly (string | null)[]) => {
		const fresh = [...new Set(envelopes)].flatMap((stored) => {
			if (stored !== null && known.has(stored)) return [];
			return [{ stored, parsed: parseDerivedAccessEnvelope(stored) }];
		});
		if (fresh.some(({ parsed }) => !parsed)) return false;
		const cost = fresh.reduce(
			(sum, { parsed }) => sum + (parsed?.sources.length ?? 0),
			0,
		);
		if (cost > left) return null;
		left -= cost;
		for (const { stored, parsed } of fresh)
			if (stored !== null && parsed)
				known.set(
					stored,
					await authorizeDerivedOutputSources(context, {
						organizationId,
						accessEnvelope: parsed,
					}),
				);
		return envelopes.every((stored) => stored !== null && known.get(stored));
	};
}

/**
 * The records the caller may see, in order, and how many were examined before
 * the request ran out of source checks. Unverifiable records are hidden rather
 * than shown with stale titles or target identifiers.
 */
async function visibleWorkspaceActivity(
	context: BaseContext,
	organizationId: string,
	rows: readonly WorkspaceActivityRow[],
	mayUseSources: ReturnType<typeof sourceAccess>,
): Promise<{ items: WorkspaceActivityItem[]; examined: number }> {
	const db = queryDb(context);
	const sources = await listWorkspaceActivitySources(db, organizationId, rows);
	const records = rows.map((row) => {
		const summary = parseSummary(sources.get(row.id));
		return {
			row,
			summary,
			revisionId:
				row.kind === "output"
					? row.changeRecordId
					: summary?.action?.revisionId,
		};
	});
	const revisions = new Map(
		(
			await listWorkspaceOutputIndexRevisionAccess(db, {
				organizationId,
				revisionIds: [
					...new Set(records.flatMap(({ revisionId }) => revisionId ?? [])),
				],
			})
		).map((revision) => [revision.id, revision]),
	);
	const currents = new Map(
		(
			await listWorkspaceOutputIndexCurrentAccess(db, {
				organizationId,
				outputIds: [
					...new Set([...revisions.values()].map(({ outputId }) => outputId)),
				],
			})
		).map((current) => [current.outputId, current]),
	);
	const items: WorkspaceActivityItem[] = [];
	for (const [examined, { row, summary, revisionId }] of records.entries()) {
		if (!summary) continue;
		if (row.kind !== "output" && !(row.kind === "run" && summary.action))
			continue;
		const outputMetadata = summary.action?.surface === "output_metadata";
		if (outputMetadata && !revisionId) continue;
		const item = mapWorkspaceActivityRow(row);
		if (summary.action) {
			item.action = summary.action;
			if (
				summary.action.resource === "conversation" &&
				(summary.action.operation === "turn.started" ||
					(summary.action.operation === "turn.finished" &&
						summary.action.outcome === "applied"))
			) {
				item.conversationId = summary.conversationId;
			}
			item.title = null;
			item.summary = null;
		}
		if (revisionId) {
			const revision = revisions.get(revisionId);
			if (
				!revision ||
				revision.workspaceId !== row.workspaceId ||
				((row.kind === "output" || outputMetadata) &&
					revision.outputId !== row.entityId)
			)
				continue;
			const current = currents.get(revision.outputId);
			if (!current || current.workspaceId !== row.workspaceId) continue;
			const allowed = await mayUseSources([
				revision.accessEnvelope,
				current.accessEnvelope,
			]);
			if (allowed === null) return { items, examined };
			if (!allowed) continue;
			item.artifact = { outputId: revision.outputId, revisionId };
			if (outputMetadata) item.title = summary.title ?? null;
		}
		items.push(item);
	}
	return { items, examined: rows.length };
}

const activity = readOs.workspaces.activity
	.use(withOrg)
	.handler(async ({ input, context }) => {
		let cursor = decodeCursor(input.before);
		if (input.before !== undefined && !cursor) {
			throw createError(ErrorCodes.BAD_REQUEST, "Invalid activity cursor");
		}
		const organizationId = context.organizationId;
		const viewer = await resolveOsWorkspaceContentViewer(context);
		// Bound database scans and downstream source authorization independently.
		// Records the viewer may not see are skipped, so keep reading until the
		// page has something to show or the scan bound is reached.
		const scanLimit = Math.max(input.limit, ACTIVITY_SCAN_MINIMUM);
		const mayUseSources = sourceAccess(context, organizationId);
		let items: WorkspaceActivityItem[] = [];
		let last: WorkspaceActivityRow | undefined;
		let examined = 0;
		let more = false;
		while (examined < scanLimit) {
			const batchSize = Math.min(input.limit, scanLimit - examined);
			const rows = await listWorkspaceActivity(
				queryDb(context),
				{ organizationId, viewer },
				{
					workspaceId: input.workspaceId,
					kinds: input.kinds,
					limit: batchSize + 1,
					before: cursor,
				},
			);
			const batch = rows.slice(0, batchSize);
			const visible = await visibleWorkspaceActivity(
				context,
				organizationId,
				batch,
				mayUseSources,
			);
			items = visible.items;
			examined += visible.examined;
			last = batch[visible.examined - 1] ?? last;
			more = rows.length > visible.examined;
			if (!more || visible.examined < batch.length || items.length > 0) break;
			if (!last) break;
			cursor = { occurredAt: last.occurredAt, seq: last.seq, id: last.id };
		}
		const people = await getMembersByAnyUserId(
			queryDb(context),
			organizationId,
			[
				...new Set(
					items.flatMap(({ actor }) =>
						actor.kind === "user" ? [actor.id] : [],
					),
				),
			],
		);
		for (const item of items) {
			if (item.actor.kind !== "user") continue;
			const person = people.get(item.actor.id);
			const name = person?.name?.trim() || person?.email;
			if (name) item.actorName = name;
		}
		return {
			items,
			coverage: "recorded_only" as const,
			next: more && last ? encodeCursor(last) : null,
		};
	});

export const osWorkspaceActivityProcedures = { activity };
