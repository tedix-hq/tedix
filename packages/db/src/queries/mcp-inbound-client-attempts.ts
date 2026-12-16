import { desc, eq, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { booleanValue } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	mcpInboundClientAttempts as d1McpInboundClientAttempts,
	type McpInboundClientAttemptRow,
} from "../schema/mcp-consent";

/** Rows an admin inventory returns at most, newest first. */
export const MAX_MCP_INBOUND_CLIENT_INVENTORY = 200;

export interface RecordMcpInboundClientAttemptParams {
	organizationId: string;
	mcpServerId: string;
	clientId: string;
	clientName: string | null;
	stage: McpInboundClientAttemptRow["lastStage"];
	mode: McpInboundClientAttemptRow["lastMode"];
	listed: boolean;
	allowed: boolean;
	at: string;
	/** A repeat inside this window only refreshes nothing: retries cost no row writes. */
	minIntervalSeconds: number;
}

/**
 * Upsert the latest decision for one organization, server and client. A repeat
 * of the same decision inside the interval writes no row; a changed decision
 * always does. A recorded client name survives a later grant check that has none.
 */
export async function recordMcpInboundClientAttempt(
	db: DbQueryClient,
	input: RecordMcpInboundClientAttemptParams,
) {
	const mcpInboundClientAttempts = coreTable(db, d1McpInboundClientAttempts);
	const denied = input.allowed ? 0 : 1;
	const since = new Date(
		Date.parse(input.at) - input.minIntervalSeconds * 1000,
	).toISOString();
	await db
		.insert(mcpInboundClientAttempts)
		.values({
			organizationId: input.organizationId,
			mcpServerId: input.mcpServerId,
			clientId: input.clientId,
			clientName: input.clientName,
			lastStage: input.stage,
			lastMode: input.mode,
			lastListed: input.listed,
			lastAllowed: input.allowed,
			attemptCount: 1,
			deniedCount: denied,
			firstSeenAt: input.at,
			lastSeenAt: input.at,
		})
		.onConflictDoUpdate({
			target: [
				mcpInboundClientAttempts.organizationId,
				mcpInboundClientAttempts.mcpServerId,
				mcpInboundClientAttempts.clientId,
			],
			set: {
				clientName: sql`COALESCE(excluded.client_name, ${mcpInboundClientAttempts.clientName})`,
				lastStage: input.stage,
				lastMode: input.mode,
				lastListed: input.listed,
				lastAllowed: input.allowed,
				attemptCount: sql`${mcpInboundClientAttempts.attemptCount} + 1`,
				deniedCount: sql`${mcpInboundClientAttempts.deniedCount} + ${denied}`,
				lastSeenAt: input.at,
			},
			setWhere: sql`${mcpInboundClientAttempts.lastSeenAt} < ${since} OR ${mcpInboundClientAttempts.lastStage} <> ${input.stage} OR ${mcpInboundClientAttempts.lastMode} <> ${input.mode} OR ${mcpInboundClientAttempts.lastListed} <> ${booleanValue(db, input.listed)} OR ${mcpInboundClientAttempts.lastAllowed} <> ${booleanValue(db, input.allowed)}`,
		});
}

/** One organization's recorded decisions, newest first. */
export async function listMcpInboundClientAttempts(
	db: DbQueryClient,
	organizationId: string,
): Promise<McpInboundClientAttemptRow[]> {
	const mcpInboundClientAttempts = coreTable(db, d1McpInboundClientAttempts);
	return db
		.select()
		.from(mcpInboundClientAttempts)
		.where(eq(mcpInboundClientAttempts.organizationId, organizationId))
		.orderBy(desc(mcpInboundClientAttempts.lastSeenAt))
		.limit(MAX_MCP_INBOUND_CLIENT_INVENTORY);
}
