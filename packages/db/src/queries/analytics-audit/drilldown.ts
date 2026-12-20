import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { getLogStores } from "../../log-stores";
import { coreStore, jsonRead, likeText } from "../../core-store/dialect";
import { readAuditStores } from "../audit-delivery/read";
import { auditExpressions, withAuditMetadataRefs } from "./expressions";
import type {
	AnalyticsAuditActivityRow,
	AnalyticsAuditDrilldownRow,
} from "./rows";

export async function listAnalyticsExecutionAuditRows(
	db: DbQueryClient,
	input: { executionId: string; organizationId?: string },
): Promise<AnalyticsAuditDrilldownRow[]> {
	const {
		auditEvents,
		auditTimestamp,
		auditMetadataNumeric,
		auditMetadata,
		auditClientId,
		auditSubjectUserId,
		auditOauthClientId,
		optionalOrganization,
	} = auditExpressions(db);
	const stores = getLogStores(db);
	if (stores) {
		const pages = await Promise.all(
			stores.partitions.map(({ db: store }) =>
				listAnalyticsExecutionAuditRows(store, input),
			),
		);
		const rows = pages
			.flat()
			.sort((a, b) => Number(a.timestamp) - Number(b.timestamp));
		return rows;
	}
	return withAuditMetadataRefs((refs) =>
		db
			.select({
				id: auditEvents.id,
				action: auditEvents.action,
				actorId: auditEvents.actorId,
				actorType: auditEvents.actorType,
				resourceId: auditEvents.resourceId,
				timestamp: auditTimestamp.as("timestamp"),
				durationMs: auditMetadataNumeric("durationMs"),
				errorCode: auditMetadata("errorCode"),
				traceId: auditMetadata("traceId"),
				clientId: auditClientId(refs).as("clientId"),
				subjectUserId: auditSubjectUserId.as("subjectUserId"),
				agentTediId: auditMetadata("agentTediId"),
				oauthClientId: auditOauthClientId(refs).as("oauthClientId"),
				delegationMode: auditMetadata("delegationMode"),
			})
			.from(auditEvents)
			.where(
				and(
					sql`${jsonRead(db, auditEvents.metadata, ["executionId"])} = ${input.executionId}`,
					inArray(auditEvents.action, [
						"mcp.code.execute",
						"mcp.code.error",
						"mcp.tool.execute",
						"mcp.tool.error",
					]),
					optionalOrganization(input.organizationId),
				),
			)
			.orderBy(asc(auditEvents.timestamp)),
	);
}

export async function listAnalyticsTraceActivity(
	db: DbQueryClient,
	input: { traceId: string; organizationId?: string },
): Promise<(AnalyticsAuditActivityRow & { id: string })[]> {
	const { auditEvents, auditActivityFields, optionalOrganization } =
		auditExpressions(db);
	const pages = await readAuditStores(
		db,
		(store) => listAnalyticsTraceActivity(store, input),
		{ order: "logs-first" },
	);
	if (pages) {
		const rows = pages
			.flat()
			.sort((a, b) => Number(a.timestamp) - Number(b.timestamp));
		return rows;
	}
	return withAuditMetadataRefs((refs) =>
		db
			.select({ id: auditEvents.id, ...auditActivityFields(refs) })
			.from(auditEvents)
			.where(
				and(
					// The Pg scaffold does not yet generate trace_id; retain D1's index.
					coreStore(db) === "postgres"
						? sql`${jsonRead(db, auditEvents.metadata, ["traceId"])} = ${input.traceId}`
						: eq(auditEvents.traceId, input.traceId),
					likeText(db, auditEvents.action, "mcp.%"),
					optionalOrganization(input.organizationId),
				),
			)
			.orderBy(asc(auditEvents.timestamp)),
	);
}
