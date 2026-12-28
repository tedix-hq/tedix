/**
 * Macs linked to an organization from the Desktop app. Each active device has
 * a name of its own within the organization: a second Mac with a name already
 * taken is linked as "<name> (2)", so the two never share calls.
 */

import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import { machineDevices } from "../schema-pg/tables/external-agents";
import { buildInsertAuditEventStatement } from "./audit/write";
import { auditWriteTable } from "./audit-delivery/tables";

const NAME_MAX = 100;
type MachineDeviceRow = typeof machineDevices.$inferSelect;

/** The first of `name`, `name (2)`, `name (3)`… that no active device uses. */
export function freeMachineDeviceName(
	name: string,
	taken: ReadonlySet<string>,
): string {
	const base = name.trim().slice(0, NAME_MAX) || "Mac";
	if (!taken.has(base.toLowerCase())) return base;
	for (let n = 2; ; n++) {
		const suffix = ` (${n})`;
		const candidate = `${base.slice(0, NAME_MAX - suffix.length)}${suffix}`;
		if (!taken.has(candidate.toLowerCase())) return candidate;
	}
}

export interface CreateMachineDeviceParams {
	id: string;
	orgId: string;
	name: string;
	keyHash: string;
	ownerAccount: string;
	linkedByUserId: string;
	linkedByName: string | null;
	linkedAt: string;
}

/**
 * Link a device under the first free name. A link that races another for the
 * same name meets the active-name unique index and tries the next name.
 */
export async function createMachineDevice(
	db: DbClient,
	params: CreateMachineDeviceParams,
): Promise<MachineDeviceRow> {
	for (let attempt = 0; ; attempt++) {
		const active = await db
			.select({ nameKey: machineDevices.nameKey })
			.from(machineDevices)
			.where(
				and(
					eq(machineDevices.orgId, params.orgId),
					isNull(machineDevices.revokedAt),
				),
			);
		const name = freeMachineDeviceName(
			params.name,
			new Set(active.map((row) => row.nameKey)),
		);
		const row = {
			id: params.id,
			orgId: params.orgId,
			name,
			nameKey: name.toLowerCase(),
			keyHash: params.keyHash,
			ownerAccount: params.ownerAccount,
			linkedByUserId: params.linkedByUserId,
			linkedByName: params.linkedByName,
			linkedAt: params.linkedAt,
			lastSeenAt: null,
			revokedAt: null,
			revokedByUserId: null,
		} satisfies MachineDeviceRow;
		try {
			await db.batch([
				db.insert(machineDevices).values(row),
				buildInsertAuditEventStatement(db, {
					organizationId: row.orgId,
					actorId: row.linkedByUserId,
					actorType: "user",
					action: "machine_device.linked",
					resourceType: "machine_device",
					resourceId: row.id,
					metadata: { name: row.name },
					occurredAt: new Date(row.linkedAt),
				}).statement,
			]);
			return row;
		} catch (error) {
			if (attempt >= 2 || !isActiveNameConflict(error)) throw error;
		}
	}
}

function isActiveNameConflict(error: unknown): boolean {
	for (let cause = error; cause;) {
		if (
			typeof cause === "object" &&
			"code" in cause &&
			cause.code === "23505" &&
			"constraint" in cause &&
			cause.constraint === "uq_machine_devices_active_name"
		)
			return true;
		cause = cause instanceof Error ? cause.cause : undefined;
	}
	return false;
}

/** The organization's active devices, oldest link first. */
export async function listMachineDevices(
	db: DbQueryClient,
	params: { orgId: string },
): Promise<MachineDeviceRow[]> {
	return db
		.select()
		.from(machineDevices)
		.where(
			and(
				eq(machineDevices.orgId, params.orgId),
				isNull(machineDevices.revokedAt),
			),
		)
		.orderBy(asc(machineDevices.linkedAt), asc(machineDevices.id));
}

/** One device of the organization, active or revoked. */
export async function getMachineDevice(
	db: DbQueryClient,
	params: { orgId: string; deviceId: string },
): Promise<MachineDeviceRow | undefined> {
	const rows = await db
		.select()
		.from(machineDevices)
		.where(
			and(
				eq(machineDevices.orgId, params.orgId),
				eq(machineDevices.id, params.deviceId),
			),
		)
		.limit(1);
	return rows[0];
}

/**
 * Every device, active or revoked, that holds a machine name, by lowercase
 * name. A name with an active device maps to it; a name whose devices were
 * all revoked maps to the latest revoked one.
 */
export async function listMachineDeviceNames(
	db: DbQueryClient,
	params: { orgId: string },
): Promise<Map<string, MachineDeviceRow>> {
	const rows = await db
		.select()
		.from(machineDevices)
		.where(eq(machineDevices.orgId, params.orgId))
		.orderBy(asc(machineDevices.linkedAt), asc(machineDevices.id));
	const names = new Map<string, MachineDeviceRow>();
	for (const row of rows) {
		const held = names.get(row.nameKey);
		if (!held || held.revokedAt !== null || row.revokedAt === null)
			names.set(row.nameKey, row);
	}
	return names;
}

/**
 * The device that holds one machine name: the active one, else the latest
 * revoked one, else undefined for a name no Mac was linked under.
 */
export async function findMachineDeviceForName(
	db: DbQueryClient,
	params: { orgId: string; machineName: string },
): Promise<MachineDeviceRow | undefined> {
	const rows = await db
		.select()
		.from(machineDevices)
		.where(
			and(
				eq(machineDevices.orgId, params.orgId),
				eq(machineDevices.nameKey, params.machineName.trim().toLowerCase()),
			),
		)
		.orderBy(
			sql`CASE WHEN ${machineDevices.revokedAt} IS NULL THEN 0 ELSE 1 END`,
			desc(machineDevices.revokedAt),
		)
		.limit(1);
	return rows[0];
}

/** Revoke an active device; false when it is unknown or already revoked. */
export async function revokeMachineDevice(
	db: DbClient,
	params: {
		orgId: string;
		deviceId: string;
		deviceName: string;
		revokedByUserId: string;
		at: string;
	},
): Promise<boolean> {
	const revoke = db
		.update(machineDevices)
		.set({ revokedAt: params.at, revokedByUserId: params.revokedByUserId })
		.where(
			and(
				eq(machineDevices.orgId, params.orgId),
				eq(machineDevices.id, params.deviceId),
				isNull(machineDevices.revokedAt),
			),
		)
		.returning({ id: machineDevices.id });
	// Only the row returned by this update can produce the audit event.
	const rows = await db.all<{ id: string }>(sql`
		WITH revoked AS (${revoke.getSQL()})
		INSERT INTO ${auditWriteTable(db)}
			(id, organization_id, actor_id, actor_type, action, resource_type, resource_id, metadata, timestamp)
		SELECT ${crypto.randomUUID()}, ${params.orgId}, ${params.revokedByUserId}, 'user',
			'machine_device.revoked', 'machine_device', ${params.deviceId},
			jsonb_build_object('name', ${params.deviceName}::text),
			to_timestamp(${Date.parse(params.at) / 1000}) FROM revoked
		RETURNING id`);
	return rows.length > 0;
}

/** Record that the device's runner reached Tedix, at most once a minute. */
export async function touchMachineDevice(
	db: DbQueryClient,
	params: { orgId: string; deviceId: string; at: string },
): Promise<void> {
	const minuteAgo = new Date(Date.parse(params.at) - 60_000).toISOString();
	await db
		.update(machineDevices)
		.set({ lastSeenAt: params.at })
		.where(
			and(
				eq(machineDevices.orgId, params.orgId),
				eq(machineDevices.id, params.deviceId),
				isNull(machineDevices.revokedAt),
				sql`(${machineDevices.lastSeenAt} IS NULL OR ${machineDevices.lastSeenAt} < ${minuteAgo})`,
			),
		);
}
