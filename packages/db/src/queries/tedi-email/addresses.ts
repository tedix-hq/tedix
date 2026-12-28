/**
 * Tedi Email Query Helpers
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { SQL } from "drizzle-orm";
import { and, count, desc, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { tediEmailAddresses } from "../../schema-pg/tables/tedi-email";
import type {
	TediEmailAddress,
	TediEmailAddressKind,
	TediEmailAddressStatus,
} from "../../schema/tedi-email";
import { isUniqueConstraintError } from "../../utils/unique-constraint";
import { normalizeEmailAddress, parseAddressParts } from "./recipients";
import { clampLimit } from "./storage-normalization";

export async function listTediEmailAddresses(
	db: DbClient,
	input: {
		tediId: string;
		organizationId: string;
		status?: TediEmailAddressStatus | "all";
	},
): Promise<TediEmailAddress[]> {
	const conditions: SQL[] = [
		eq(tediEmailAddresses.tediId, input.tediId),
		eq(tediEmailAddresses.organizationId, input.organizationId),
	];
	if (input.status && input.status !== "all") {
		conditions.push(eq(tediEmailAddresses.status, input.status));
	}
	return db
		.select()
		.from(tediEmailAddresses)
		.where(and(...conditions))
		.orderBy(tediEmailAddresses.domain, tediEmailAddresses.localPart);
}

export async function listTediEmailAddressRequests(
	db: DbClient,
	input: {
		organizationId?: string;
		tediId?: string;
		status?: TediEmailAddressStatus | "all";
		domain?: string;
		kind?: TediEmailAddressKind;
		limit?: number;
	},
): Promise<{ addresses: TediEmailAddress[]; total: number }> {
	const conditions: SQL[] = [];
	if (input.organizationId) {
		conditions.push(
			eq(tediEmailAddresses.organizationId, input.organizationId),
		);
	}
	if (input.tediId) {
		conditions.push(eq(tediEmailAddresses.tediId, input.tediId));
	}
	if (input.status && input.status !== "all") {
		conditions.push(eq(tediEmailAddresses.status, input.status));
	}
	if (input.domain) {
		conditions.push(eq(tediEmailAddresses.domain, input.domain.toLowerCase()));
	}
	if (input.kind) {
		conditions.push(eq(tediEmailAddresses.kind, input.kind));
	}

	const where = conditions.length > 0 ? and(...conditions) : undefined;
	const [addresses, [counted]] = await db.batch([
		db
			.select()
			.from(tediEmailAddresses)
			.where(where)
			.orderBy(
				desc(tediEmailAddresses.updatedAt),
				tediEmailAddresses.domain,
				tediEmailAddresses.localPart,
			)
			.limit(clampLimit(input.limit)),
		db.select({ total: count() }).from(tediEmailAddresses).where(where),
	]);

	return { addresses, total: counted?.total ?? 0 };
}

export async function getActiveTediEmailAddressByAddress(
	db: DbClient,
	address: string,
): Promise<TediEmailAddress | null> {
	return (
		(await db.query.tediEmailAddresses.findFirst({
			where: {
				address: normalizeEmailAddress(address),
				status: "active",
			},
		})) ?? null
	);
}

export async function getTediEmailAddressById(
	db: DbClient,
	id: string,
): Promise<TediEmailAddress | null> {
	return (
		(await db.query.tediEmailAddresses.findFirst({
			where: { id },
		})) ?? null
	);
}

export class TediEmailAddressInvalidError extends Error {
	constructor() {
		super("Email address must include local part and domain");
		this.name = "TediEmailAddressInvalidError";
	}
}

export class TediEmailAddressConflictError extends Error {
	constructor(address: string) {
		super(`Email address is already assigned: ${address}`);
		this.name = "TediEmailAddressConflictError";
	}
}

export async function createTediEmailAddress(
	db: DbClient,
	input: {
		tediId: string;
		organizationId: string;
		address: string;
		kind: TediEmailAddressKind;
		status?: TediEmailAddressStatus;
		routingPolicy?: Record<string, JsonValue> | null;
		createdBy?: string | null;
	},
): Promise<TediEmailAddress> {
	const address = normalizeEmailAddress(input.address);
	const parts = parseAddressParts(address);
	if (!parts.localPart || !parts.domain) {
		throw new TediEmailAddressInvalidError();
	}

	try {
		const rows = await db
			.insert(tediEmailAddresses)
			.values({
				id: crypto.randomUUID(),
				organizationId: input.organizationId,
				tediId: input.tediId,
				address,
				localPart: parts.localPart,
				domain: parts.domain,
				kind: input.kind,
				status: input.status ?? "reserved",
				routingPolicy: input.routingPolicy ?? null,
				createdBy: input.createdBy ?? null,
			})
			.returning();
		return rows[0]!;
	} catch (err) {
		if (!isUniqueConstraintError(err)) throw err;
		const existing = await db.query.tediEmailAddresses.findFirst({
			where: { address },
		});
		if (
			existing &&
			existing.tediId === input.tediId &&
			existing.organizationId === input.organizationId
		) {
			return existing;
		}
		throw new TediEmailAddressConflictError(address);
	}
}

export async function updateTediEmailAddressStatus(
	db: DbClient,
	input: {
		id: string;
		tediId: string;
		organizationId: string;
		status?: TediEmailAddressStatus;
		routingPolicy?: Record<string, JsonValue> | null;
	},
): Promise<TediEmailAddress | null> {
	const rows = await db
		.update(tediEmailAddresses)
		.set({
			...(input.status !== undefined ? { status: input.status } : {}),
			...(input.routingPolicy !== undefined
				? { routingPolicy: input.routingPolicy }
				: {}),
			updatedAt: sql`(CURRENT_TIMESTAMP)`,
		})
		.where(
			and(
				eq(tediEmailAddresses.id, input.id),
				eq(tediEmailAddresses.tediId, input.tediId),
				eq(tediEmailAddresses.organizationId, input.organizationId),
			),
		)
		.returning();
	return rows[0] ?? null;
}

export async function updateTediEmailAddressProvisioning(
	db: DbClient,
	input: {
		id: string;
		status: TediEmailAddressStatus;
		routingPolicy?: Record<string, JsonValue> | null;
	},
): Promise<TediEmailAddress | null> {
	const rows = await db
		.update(tediEmailAddresses)
		.set({
			status: input.status,
			...(input.routingPolicy !== undefined
				? { routingPolicy: input.routingPolicy }
				: {}),
			updatedAt: sql`(CURRENT_TIMESTAMP)`,
		})
		.where(eq(tediEmailAddresses.id, input.id))
		.returning();
	return rows[0] ?? null;
}

/** Tenant-scoped delete; returns the removed row or null when no row matched. */
export async function deleteTediEmailAddress(
	db: DbClient,
	input: { id: string; tediId: string; organizationId: string },
): Promise<TediEmailAddress | null> {
	const rows = await db
		.delete(tediEmailAddresses)
		.where(
			and(
				eq(tediEmailAddresses.id, input.id),
				eq(tediEmailAddresses.tediId, input.tediId),
				eq(tediEmailAddresses.organizationId, input.organizationId),
			),
		)
		.returning();
	return rows[0] ?? null;
}
