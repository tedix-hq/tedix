/**
 * MCP payment account and reservation queries.
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, desc, eq } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import {
	type McpPaymentAccount,
	type McpPaymentReservation,
	type McpPaymentReservationStatus,
	mcpPaymentAccounts as schemaMcpPaymentAccounts,
	mcpPaymentReservations as schemaMcpPaymentReservations,
	type NewMcpPaymentAccount,
	type NewMcpPaymentReservation,
} from "../schema/mcp-payments";
import { nowTimestamp } from "./mcp-payments-sql";

export interface ListMcpPaymentAccountsOptions {
	organizationId: string;
	tediId?: string;
	appSlug?: string;
	network?: string;
	asset?: string;
	status?: "active" | "paused" | "disabled";
	limit: number;
}

export async function listMcpPaymentAccounts(
	db: DbClient,
	options: ListMcpPaymentAccountsOptions,
): Promise<McpPaymentAccount[]> {
	const mcpPaymentAccounts = coreTable(db, schemaMcpPaymentAccounts);
	const conditions = [
		eq(mcpPaymentAccounts.organizationId, options.organizationId),
	];
	if (options.tediId) {
		conditions.push(eq(mcpPaymentAccounts.tediId, options.tediId));
	}
	if (options.appSlug) {
		conditions.push(eq(mcpPaymentAccounts.appSlug, options.appSlug));
	}
	if (options.network) {
		conditions.push(eq(mcpPaymentAccounts.network, options.network));
	}
	if (options.asset) {
		conditions.push(eq(mcpPaymentAccounts.asset, options.asset));
	}
	if (options.status) {
		conditions.push(eq(mcpPaymentAccounts.status, options.status));
	}

	return db
		.select()
		.from(mcpPaymentAccounts)
		.where(and(...conditions))
		.orderBy(desc(mcpPaymentAccounts.updatedAt))
		.limit(options.limit);
}

export async function upsertMcpPaymentAccount(
	db: DbClient,
	account: NewMcpPaymentAccount,
): Promise<McpPaymentAccount> {
	const mcpPaymentAccounts = coreTable(db, schemaMcpPaymentAccounts);
	const [row] = await db
		.insert(mcpPaymentAccounts)
		.values(account)
		.onConflictDoUpdate({
			target: mcpPaymentAccounts.id,
			set: {
				label: account.label,
				status: account.status ?? "active",
				custodyMode: account.custodyMode ?? "mock",
				signerProvider: account.signerProvider ?? "mock",
				metadata: account.metadata,
				updatedBy: account.updatedBy ?? account.createdBy ?? null,
				updatedAt: nowTimestamp(db),
			},
		})
		.returning();
	if (!row)
		throw new Error(`Failed to upsert mcp_payment_account ${account.id}`);
	return row;
}

export interface ListMcpPaymentReservationsOptions {
	organizationId: string;
	tediId?: string;
	appSlug?: string;
	toolId?: string;
	requirementId?: string;
	status?: McpPaymentReservationStatus;
	limit: number;
}

export async function listMcpPaymentReservations(
	db: DbClient,
	options: ListMcpPaymentReservationsOptions,
): Promise<McpPaymentReservation[]> {
	const mcpPaymentReservations = coreTable(db, schemaMcpPaymentReservations);
	const conditions = [
		eq(mcpPaymentReservations.organizationId, options.organizationId),
	];
	if (options.tediId) {
		conditions.push(eq(mcpPaymentReservations.tediId, options.tediId));
	}
	if (options.appSlug) {
		conditions.push(eq(mcpPaymentReservations.appSlug, options.appSlug));
	}
	if (options.toolId) {
		conditions.push(eq(mcpPaymentReservations.toolId, options.toolId));
	}
	if (options.requirementId) {
		conditions.push(
			eq(mcpPaymentReservations.requirementId, options.requirementId),
		);
	}
	if (options.status) {
		conditions.push(eq(mcpPaymentReservations.status, options.status));
	}

	return db
		.select()
		.from(mcpPaymentReservations)
		.where(and(...conditions))
		.orderBy(desc(mcpPaymentReservations.updatedAt))
		.limit(options.limit);
}

export async function upsertMcpPaymentReservation(
	db: DbClient,
	reservation: NewMcpPaymentReservation,
): Promise<McpPaymentReservation> {
	const mcpPaymentReservations = coreTable(db, schemaMcpPaymentReservations);
	const [row] = await db
		.insert(mcpPaymentReservations)
		.values(reservation)
		.onConflictDoUpdate({
			target: mcpPaymentReservations.id,
			set: {
				accountId: reservation.accountId ?? null,
				policyId: reservation.policyId ?? null,
				status: reservation.status ?? "reserved",
				resource: reservation.resource,
				expiresAt: reservation.expiresAt,
				metadata: reservation.metadata,
				updatedAt: nowTimestamp(db),
			},
		})
		.returning();
	if (!row) {
		throw new Error(
			`Failed to upsert mcp_payment_reservation ${reservation.id}`,
		);
	}
	return row;
}

export async function updateMcpPaymentReservationStatus(
	db: DbClient,
	params: {
		requirementId: string;
		organizationId: string;
		status: McpPaymentReservationStatus;
		settledEventId?: string | null;
		metadata?: Record<string, JsonValue>;
	},
): Promise<McpPaymentReservation | null> {
	const mcpPaymentReservations = coreTable(db, schemaMcpPaymentReservations);
	const [row] = await db
		.update(mcpPaymentReservations)
		.set({
			status: params.status,
			settledEventId: params.settledEventId ?? null,
			metadata: params.metadata,
			updatedAt: nowTimestamp(db),
		})
		.where(
			and(
				eq(mcpPaymentReservations.requirementId, params.requirementId),
				eq(mcpPaymentReservations.organizationId, params.organizationId),
			),
		)
		.returning();
	return row ?? null;
}
