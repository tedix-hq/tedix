import { eq, sql } from "drizzle-orm";
import { auditReadTable } from "../audit-delivery/tables";
import type { DbQueryClient } from "../../query-client";
import { auditSqlFor } from "./store-sql";

export function auditWindowTime(db: DbQueryClient, seconds: number) {
	return auditSqlFor(db).windowTime(seconds);
}

export function auditExpressions(db: DbQueryClient) {
	const auditEvents = auditReadTable(db);
	const dialect = auditSqlFor(db);
	const { auditMetadataRefs } = dialect;
	const auditSubjectUserId = sql<string | null>`coalesce(
		${dialect.text(auditEvents.metadata, ["subjectUserId"])},
		CASE WHEN ${dialect.isTrue(auditEvents.metadata, ["subjectIsActor"])} THEN ${auditEvents.actorId} END
	)`;
	// Consumers merge log pages using epoch seconds, not decoded Dates.
	const auditTimestamp =
		sql<number>`${dialect.epochSeconds(auditEvents.timestamp)}`.mapWith(Number);
	function auditMetadata(key: string) {
		return sql<string | null>`${dialect.text(auditEvents.metadata, [key])}`.as(
			key,
		);
	}
	function auditMetadataNumber(key: string) {
		return sql<number | null>`${dialect.value(auditEvents.metadata, [key])}`
			.mapWith(Number)
			.as(key);
	}
	function auditMetadataNumeric(key: string) {
		return sql<
			number | string | null
		>`${dialect.value(auditEvents.metadata, [key])}`.as(key);
	}
	function auditReferencedMetadata(
		key: "appId" | "clientId",
		refKey: "a" | "c",
		kind: "app" | "client",
	) {
		return sql<string | null>`coalesce(
		${dialect.text(auditEvents.metadata, [key])},
		(
			select ${auditMetadataRefs.value}
			from ${auditMetadataRefs}
			where ${auditMetadataRefs.organizationId} = ${auditEvents.organizationId}
				and ${auditMetadataRefs.ref} = ${dialect.text(auditEvents.metadata, ["_r", refKey])}
				and ${auditMetadataRefs.kind} = ${kind}
		)
	)`;
	}

	function auditAppId() {
		return auditReferencedMetadata("appId", "a", "app");
	}

	function auditClientId() {
		return auditReferencedMetadata("clientId", "c", "client");
	}

	function auditAppMatches(appId: string) {
		return sql`(
		${dialect.text(auditEvents.metadata, ["appId"])} = ${appId}
		or ${dialect.text(auditEvents.metadata, ["_r", "a"])} = (
			select ${auditMetadataRefs.ref}
			from ${auditMetadataRefs}
			where ${auditMetadataRefs.organizationId} = ${auditEvents.organizationId}
				and ${auditMetadataRefs.kind} = 'app'
				and ${auditMetadataRefs.value} = ${appId}
		)
	)`;
	}

	function auditOauthClientId() {
		return sql<
			string | null
		>`coalesce(${auditClientId()}, ${dialect.text(auditEvents.metadata, ["oauthClientId"])})`;
	}

	function auditActivityFields() {
		return {
			action: auditEvents.action,
			actorId: auditEvents.actorId,
			actorType: auditEvents.actorType,
			resourceId: auditEvents.resourceId,
			timestamp: auditTimestamp.as("timestamp"),
			appId: auditAppId().as("appId"),
			durationMs: auditMetadataNumeric("durationMs"),
			errorCode: auditMetadata("errorCode"),
			executionId: auditMetadata("executionId"),
			traceId: auditMetadata("traceId"),
			clientId: auditClientId().as("clientId"),
			subjectUserId: auditSubjectUserId.as("subjectUserId"),
			agentTediId: auditMetadata("agentTediId"),
			oauthClientId: auditOauthClientId().as("oauthClientId"),
			delegationMode: auditMetadata("delegationMode"),
			denialReason: auditMetadata("denialReason"),
			httpStatus: auditMetadataNumeric("httpStatus"),
			mcpMethod: auditMetadata("mcpMethod"),
			riskTier: auditMetadata("riskTier"),
		};
	}

	function optionalOrganization(organizationId: string | undefined) {
		return organizationId
			? eq(auditEvents.organizationId, organizationId)
			: undefined;
	}

	function optionalActivityScope(input: {
		organizationId?: string;
		appId?: string;
		actorId?: string;
	}) {
		return [
			optionalOrganization(input.organizationId),
			input.appId ? auditAppMatches(input.appId) : undefined,
			input.actorId ? eq(auditEvents.actorId, input.actorId) : undefined,
		];
	}
	return {
		dialect,
		auditEvents,
		auditSubjectUserId,
		auditTimestamp,
		auditMetadata,
		auditMetadataNumber,
		auditMetadataNumeric,
		auditAppMatches,
		auditClientId,
		auditOauthClientId,
		auditActivityFields,
		optionalOrganization,
		optionalActivityScope,
	};
}
