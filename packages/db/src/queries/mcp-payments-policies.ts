/**
 * MCP payment policy queries: list, upsert, disable and effective-policy
 * resolution.
 */

import { and, desc, eq, isNull, or } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import {
	type McpPaymentPolicy,
	mcpPaymentPolicies as schemaMcpPaymentPolicies,
	type NewMcpPaymentPolicy,
} from "../schema/mcp-payments";
import { nowTimestamp } from "./mcp-payments-sql";

export interface ListMcpPaymentPoliciesOptions {
	organizationId: string;
	tediId?: string;
	appSlug?: string;
	toolId?: string;
	enabled?: boolean;
	limit: number;
}

export async function listMcpPaymentPolicies(
	db: DbClient,
	options: ListMcpPaymentPoliciesOptions,
): Promise<McpPaymentPolicy[]> {
	const mcpPaymentPolicies = coreTable(db, schemaMcpPaymentPolicies);
	const conditions = [
		eq(mcpPaymentPolicies.organizationId, options.organizationId),
	];
	if (options.tediId) {
		conditions.push(eq(mcpPaymentPolicies.tediId, options.tediId));
	}
	if (options.appSlug) {
		conditions.push(eq(mcpPaymentPolicies.appSlug, options.appSlug));
	}
	if (options.toolId) {
		conditions.push(eq(mcpPaymentPolicies.toolId, options.toolId));
	}
	if (options.enabled !== undefined) {
		conditions.push(eq(mcpPaymentPolicies.enabled, options.enabled));
	}

	return db
		.select()
		.from(mcpPaymentPolicies)
		.where(and(...conditions))
		.orderBy(desc(mcpPaymentPolicies.updatedAt))
		.limit(options.limit);
}

export async function upsertMcpPaymentPolicy(
	db: DbClient,
	policy: NewMcpPaymentPolicy,
): Promise<McpPaymentPolicy> {
	const mcpPaymentPolicies = coreTable(db, schemaMcpPaymentPolicies);
	const [row] = await db
		.insert(mcpPaymentPolicies)
		.values(policy)
		.onConflictDoUpdate({
			target: mcpPaymentPolicies.id,
			set: {
				enabled: policy.enabled ?? true,
				maxAmount: policy.maxAmount,
				...(policy.maxTransactionAmount !== undefined
					? { maxTransactionAmount: policy.maxTransactionAmount }
					: {}),
				...(policy.allowedRecipients !== undefined
					? { allowedRecipients: policy.allowedRecipients }
					: {}),
				...(policy.allowedTools !== undefined
					? { allowedTools: policy.allowedTools }
					: {}),
				windowSeconds: policy.windowSeconds ?? 86_400,
				mode: policy.mode ?? "enforce",
				updatedBy: policy.updatedBy ?? policy.createdBy ?? null,
				updatedAt: nowTimestamp(db),
			},
		})
		.returning();
	if (!row) throw new Error(`Failed to upsert mcp_payment_policy ${policy.id}`);
	return row;
}

export async function getMcpPaymentPolicyById(
	db: DbClient,
	params: { id: string; organizationId: string },
): Promise<McpPaymentPolicy | null> {
	const mcpPaymentPolicies = coreTable(db, schemaMcpPaymentPolicies);
	const [row] = await db
		.select()
		.from(mcpPaymentPolicies)
		.where(
			and(
				eq(mcpPaymentPolicies.id, params.id),
				eq(mcpPaymentPolicies.organizationId, params.organizationId),
			),
		)
		.limit(1);
	return row ?? null;
}

export async function disableMcpPaymentPolicy(
	db: DbClient,
	params: { id: string; organizationId: string; updatedBy?: string | null },
): Promise<McpPaymentPolicy | null> {
	const mcpPaymentPolicies = coreTable(db, schemaMcpPaymentPolicies);
	const [row] = await db
		.update(mcpPaymentPolicies)
		.set({
			enabled: false,
			updatedBy: params.updatedBy ?? null,
			updatedAt: nowTimestamp(db),
		})
		.where(
			and(
				eq(mcpPaymentPolicies.id, params.id),
				eq(mcpPaymentPolicies.organizationId, params.organizationId),
			),
		)
		.returning();
	return row ?? null;
}

export interface EffectiveMcpPaymentPolicyOptions {
	organizationId: string;
	tediId?: string | null;
	appSlug: string;
	toolId: string;
	currency: string;
	network: string;
}

export async function getEffectiveMcpPaymentPolicy(
	db: DbClient,
	options: EffectiveMcpPaymentPolicyOptions,
): Promise<McpPaymentPolicy | null> {
	const mcpPaymentPolicies = coreTable(db, schemaMcpPaymentPolicies);
	const rows = await db
		.select()
		.from(mcpPaymentPolicies)
		.where(
			and(
				eq(mcpPaymentPolicies.organizationId, options.organizationId),
				eq(mcpPaymentPolicies.enabled, true),
				eq(mcpPaymentPolicies.currency, options.currency),
				eq(mcpPaymentPolicies.network, options.network),
				options.tediId
					? or(
							isNull(mcpPaymentPolicies.tediId),
							eq(mcpPaymentPolicies.tediId, options.tediId),
						)
					: isNull(mcpPaymentPolicies.tediId),
				or(
					isNull(mcpPaymentPolicies.appSlug),
					eq(mcpPaymentPolicies.appSlug, options.appSlug),
				),
				or(
					isNull(mcpPaymentPolicies.toolId),
					eq(mcpPaymentPolicies.toolId, options.toolId),
				),
			),
		);

	return (
		rows
			.map((row) => ({
				row,
				score:
					(row.tediId === options.tediId ? 4 : 0) +
					(row.appSlug === options.appSlug ? 2 : 0) +
					(row.toolId === options.toolId ? 1 : 0),
			}))
			.sort((a, b) => {
				if (b.score !== a.score) return b.score - a.score;
				return String(b.row.updatedAt ?? "").localeCompare(
					String(a.row.updatedAt ?? ""),
				);
			})[0]?.row ?? null
	);
}
