/**
 * MCP payment event ledger queries: inserts, receipts, lookups and spend
 * summaries.
 */

import { and, desc, eq, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import {
	type McpPaymentEvent,
	type McpPaymentStatus,
	mcpPaymentEvents as schemaMcpPaymentEvents,
	type NewMcpPaymentEvent,
} from "../schema/mcp-payments";
import { createdAtGte, realAmount } from "./mcp-payments-sql";

export async function insertMcpPaymentEvent(
	db: DbClient,
	event: NewMcpPaymentEvent,
): Promise<McpPaymentEvent> {
	const mcpPaymentEvents = coreTable(db, schemaMcpPaymentEvents);
	const [row] = await db.insert(mcpPaymentEvents).values(event).returning();
	if (!row) {
		throw new Error(`Failed to insert mcp_payment_event ${event.id}`);
	}
	return row;
}
export interface ListMcpPaymentEventsOptions {
	organizationId: string;
	appSlug?: string;
	toolId?: string;
	requirementId?: string;
	tediId?: string;
	status?: McpPaymentStatus;
	limit: number;
}

export async function listMcpPaymentEvents(
	db: DbClient,
	options: ListMcpPaymentEventsOptions,
): Promise<McpPaymentEvent[]> {
	const mcpPaymentEvents = coreTable(db, schemaMcpPaymentEvents);
	const conditions = [
		eq(mcpPaymentEvents.organizationId, options.organizationId),
	];
	if (options.appSlug) {
		conditions.push(eq(mcpPaymentEvents.appSlug, options.appSlug));
	}
	if (options.toolId) {
		conditions.push(eq(mcpPaymentEvents.toolId, options.toolId));
	}
	if (options.requirementId) {
		conditions.push(eq(mcpPaymentEvents.requirementId, options.requirementId));
	}
	if (options.tediId) {
		conditions.push(eq(mcpPaymentEvents.tediId, options.tediId));
	}
	if (options.status) {
		conditions.push(eq(mcpPaymentEvents.status, options.status));
	}

	return db
		.select()
		.from(mcpPaymentEvents)
		.where(and(...conditions))
		.orderBy(desc(mcpPaymentEvents.createdAt))
		.limit(options.limit);
}

export async function getMcpPaymentReceiptById(
	db: DbClient,
	params: {
		id: string;
		organizationId: string;
	},
): Promise<McpPaymentEvent | null> {
	const mcpPaymentEvents = coreTable(db, schemaMcpPaymentEvents);
	const [row] = await db
		.select()
		.from(mcpPaymentEvents)
		.where(
			and(
				eq(mcpPaymentEvents.id, params.id),
				eq(mcpPaymentEvents.organizationId, params.organizationId),
				eq(mcpPaymentEvents.status, "settled"),
				eq(mcpPaymentEvents.settled, true),
			),
		)
		.limit(1);

	return row ?? null;
}

export async function getMcpPaymentEventByIdForOrg(
	db: DbClient,
	params: {
		id: string;
		organizationId: string;
	},
): Promise<McpPaymentEvent | null> {
	const mcpPaymentEvents = coreTable(db, schemaMcpPaymentEvents);
	const [row] = await db
		.select()
		.from(mcpPaymentEvents)
		.where(
			and(
				eq(mcpPaymentEvents.id, params.id),
				eq(mcpPaymentEvents.organizationId, params.organizationId),
			),
		)
		.limit(1);

	return row ?? null;
}

export async function listMcpPaymentEventsByRequirementForOrg(
	db: DbClient,
	params: {
		requirementId: string;
		organizationId: string;
	},
): Promise<McpPaymentEvent[]> {
	const mcpPaymentEvents = coreTable(db, schemaMcpPaymentEvents);
	return db
		.select()
		.from(mcpPaymentEvents)
		.where(
			and(
				eq(mcpPaymentEvents.requirementId, params.requirementId),
				eq(mcpPaymentEvents.organizationId, params.organizationId),
			),
		)
		.orderBy(desc(mcpPaymentEvents.createdAt));
}

export interface McpPaymentSpendSummaryOptions {
	organizationId: string;
	tediId?: string;
	appSlug?: string;
	toolId?: string;
	since: string;
	limit: number;
}

export interface McpPaymentSpendSummaryRow {
	appSlug: string;
	toolId: string;
	currency: string | null;
	asset: string | null;
	network: string;
	settledCount: number;
	totalAmount: number;
	firstSettledAt: string | null;
	lastSettledAt: string | null;
}

export async function getMcpPaymentSpendSummary(
	db: DbClient,
	options: McpPaymentSpendSummaryOptions,
): Promise<McpPaymentSpendSummaryRow[]> {
	const mcpPaymentEvents = coreTable(db, schemaMcpPaymentEvents);
	const conditions = [
		eq(mcpPaymentEvents.organizationId, options.organizationId),
		eq(mcpPaymentEvents.status, "settled"),
		eq(mcpPaymentEvents.settled, true),
		createdAtGte(db, mcpPaymentEvents.createdAt, options.since),
	];
	if (options.tediId) {
		conditions.push(eq(mcpPaymentEvents.tediId, options.tediId));
	}
	if (options.appSlug) {
		conditions.push(eq(mcpPaymentEvents.appSlug, options.appSlug));
	}
	if (options.toolId) {
		conditions.push(eq(mcpPaymentEvents.toolId, options.toolId));
	}

	const rows = await db
		.select({
			appSlug: mcpPaymentEvents.appSlug,
			toolId: mcpPaymentEvents.toolId,
			currency: mcpPaymentEvents.currency,
			asset: mcpPaymentEvents.asset,
			network: mcpPaymentEvents.network,
			settledCount: sql<number>`count(*)`,
			totalAmount: sql<number>`sum(${realAmount(db, mcpPaymentEvents.amount)})`,
			firstSettledAt: sql<string>`min(${mcpPaymentEvents.createdAt})`,
			lastSettledAt: sql<string>`max(${mcpPaymentEvents.createdAt})`,
		})
		.from(mcpPaymentEvents)
		.where(and(...conditions))
		.groupBy(
			mcpPaymentEvents.appSlug,
			mcpPaymentEvents.toolId,
			mcpPaymentEvents.currency,
			mcpPaymentEvents.asset,
			mcpPaymentEvents.network,
		)
		.orderBy(desc(sql`sum(${realAmount(db, mcpPaymentEvents.amount)})`))
		.limit(options.limit);

	return rows.map((row) => ({
		appSlug: row.appSlug,
		toolId: row.toolId,
		currency: row.currency,
		asset: row.asset,
		network: row.network,
		settledCount: Number(row.settledCount ?? 0),
		totalAmount: Number(row.totalAmount ?? 0),
		firstSettledAt: row.firstSettledAt ?? null,
		lastSettledAt: row.lastSettledAt ?? null,
	}));
}
