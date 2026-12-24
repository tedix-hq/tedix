import { auditMetadataRefs as coreAuditMetadataRefs } from "../../schema-pg/core";
import { eq, sql } from "drizzle-orm";
import {
	booleanValue,
	coreStore,
	dateTime,
	jsonRead,
	unixTime,
} from "../../core-store/dialect";
import { auditMetadataRefs as logAuditMetadataRefs } from "../../schema/audit-metadata-refs";
import { isMissingAuditMetadataRefsTable } from "../../utils/audit-metadata-refs";
import { auditReadTable } from "../audit-delivery/tables";
import type { DbQueryClient } from "../../query-client";

export function auditWindowTime(db: DbQueryClient, seconds: number) {
	return coreStore(db) === "postgres"
		? dateTime(db, sql`${seconds}`)
		: sql`${seconds}`;
}

/**
 * Run a read that resolves compact identifiers through `audit_metadata_refs`.
 * A logs database that has not received that migration cannot hold compact
 * rows either, so the same read runs there against the inline identifiers.
 */
export async function withAuditMetadataRefs<T>(
	read: (refs: boolean) => Promise<T>,
): Promise<T> {
	try {
		return await read(true);
	} catch (error) {
		if (!isMissingAuditMetadataRefsTable(error)) throw error;
		return read(false);
	}
}

export function auditExpressions(db: DbQueryClient) {
	const auditEvents = auditReadTable(db);
	const auditMetadataRefs =
		coreStore(db) === "postgres" ? coreAuditMetadataRefs : logAuditMetadataRefs;
	const auditSubjectUserId = sql<string | null>`coalesce(
		${jsonRead(db, auditEvents.metadata, ["subjectUserId"])},
		CASE WHEN ${jsonRead(db, auditEvents.metadata, ["subjectIsActor"], "boolean")} = ${booleanValue(db, true)} THEN ${auditEvents.actorId} END
	)`;
	// Consumers merge log pages using epoch seconds, not decoded Dates.
	const auditTimestamp =
		sql<number>`${coreStore(db) === "postgres" ? unixTime(db, auditEvents.timestamp) : auditEvents.timestamp}`.mapWith(
			Number,
		);
	function auditMetadata(key: string) {
		return sql<string | null>`${jsonRead(db, auditEvents.metadata, [key])}`.as(
			key,
		);
	}
	function auditMetadataNumber(key: string) {
		return sql<
			number | null
		>`${jsonRead(db, auditEvents.metadata, [key], "json")}`
			.mapWith(Number)
			.as(key);
	}
	function auditMetadataNumeric(key: string) {
		return sql<
			number | string | null
		>`${jsonRead(db, auditEvents.metadata, [key], "json")}`.as(key);
	}
	function auditReferencedMetadata(
		refs: boolean,
		key: "appId" | "clientId",
		refKey: "a" | "c",
		kind: "app" | "client",
	) {
		if (!refs)
			return sql<string | null>`${jsonRead(db, auditEvents.metadata, [key])}`;
		return sql<string | null>`coalesce(
		${jsonRead(db, auditEvents.metadata, [key])},
		(
			select ${auditMetadataRefs.value}
			from ${auditMetadataRefs}
			where ${auditMetadataRefs.organizationId} = ${auditEvents.organizationId}
				and ${auditMetadataRefs.ref} = ${jsonRead(db, auditEvents.metadata, ["_r", refKey])}
				and ${auditMetadataRefs.kind} = ${kind}
		)
	)`;
	}

	function auditAppId(refs: boolean) {
		return auditReferencedMetadata(refs, "appId", "a", "app");
	}

	function auditClientId(refs: boolean) {
		return auditReferencedMetadata(refs, "clientId", "c", "client");
	}

	function auditAppMatches(refs: boolean, appId: string) {
		if (!refs)
			return sql`${jsonRead(db, auditEvents.metadata, ["appId"])} = ${appId}`;
		return sql`(
		${jsonRead(db, auditEvents.metadata, ["appId"])} = ${appId}
		or ${jsonRead(db, auditEvents.metadata, ["_r", "a"])} = (
			select ${auditMetadataRefs.ref}
			from ${auditMetadataRefs}
			where ${auditMetadataRefs.organizationId} = ${auditEvents.organizationId}
				and ${auditMetadataRefs.kind} = 'app'
				and ${auditMetadataRefs.value} = ${appId}
		)
	)`;
	}

	function auditOauthClientId(refs: boolean) {
		return sql<
			string | null
		>`coalesce(${auditClientId(refs)}, ${jsonRead(db, auditEvents.metadata, ["oauthClientId"])})`;
	}

	function auditActivityFields(refs: boolean) {
		return {
			action: auditEvents.action,
			actorId: auditEvents.actorId,
			actorType: auditEvents.actorType,
			resourceId: auditEvents.resourceId,
			timestamp: auditTimestamp.as("timestamp"),
			appId: auditAppId(refs).as("appId"),
			durationMs: auditMetadataNumeric("durationMs"),
			errorCode: auditMetadata("errorCode"),
			executionId: auditMetadata("executionId"),
			traceId: auditMetadata("traceId"),
			clientId: auditClientId(refs).as("clientId"),
			subjectUserId: auditSubjectUserId.as("subjectUserId"),
			agentTediId: auditMetadata("agentTediId"),
			oauthClientId: auditOauthClientId(refs).as("oauthClientId"),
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

	function optionalActivityScope(
		refs: boolean,
		input: {
			organizationId?: string;
			appId?: string;
			actorId?: string;
		},
	) {
		return [
			optionalOrganization(input.organizationId),
			input.appId ? auditAppMatches(refs, input.appId) : undefined,
			input.actorId ? eq(auditEvents.actorId, input.actorId) : undefined,
		];
	}
	return {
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
