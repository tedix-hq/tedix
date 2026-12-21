/**
 * Macs linked to an organization from the Desktop app. Each active device has
 * a name of its own within the organization: a second Mac with a name already
 * taken is linked as "<name> (2)", so the two never share calls.
 */

import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { coreStore, jsonParameter } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	machineDevices as schemaMachineDevices,
	type MachineDeviceRow,
} from "../schema/machines";
import { buildInsertAuditEventStatement } from "./audit/write";
import { auditWriteTable } from "./audit-delivery/tables";

const NAME_MAX = 100;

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
	const machineDevices = coreTable(db, schemaMachineDevices);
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
			/UNIQUE constraint failed: machine_devices\.org_id, machine_devices\.name_key\b|duplicate key value violates unique constraint "uq_machine_devices_active_name"/i.test(
				String(cause),
			)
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
	const machineDevices = coreTable(db, schemaMachineDevices);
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
	const machineDevices = coreTable(db, schemaMachineDevices);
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
	const machineDevices = coreTable(db, schemaMachineDevices);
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
	const machineDevices = coreTable(db, schemaMachineDevices);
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
	const machineDevices = coreTable(db, schemaMachineDevices);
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
	const audit = sql`
		INSERT INTO ${auditWriteTable(db)}
			(id, organization_id, actor_id, actor_type, action, resource_type, resource_id, metadata, timestamp)
		SELECT ${crypto.randomUUID()}, ${params.orgId}, ${params.revokedByUserId}, 'user',
			'machine_device.revoked', 'machine_device', ${params.deviceId},
			${jsonParameter(db, { name: params.deviceName })},`;
	const seconds = Date.parse(params.at) / 1000;
	if (coreStore(db) === "postgres") {
		// Only the row returned by this update can produce the audit event.
		const rows = await db.all<{ id: string }>(sql`
			WITH revoked AS (${revoke.getSQL()})
			${audit} to_timestamp(${seconds}) FROM revoked
			RETURNING id`);
		return rows.length > 0;
	}
	// In the D1 batch, changes() refers to the immediately preceding update.
	const [rows] = await db.batch([
		revoke,
		db.run(sql`${audit} ${Math.floor(seconds)} WHERE changes() = 1`),
	]);
	return rows.length > 0;
}

/** Record that the device's runner reached Tedix, at most once a minute. */
export async function touchMachineDevice(
	db: DbQueryClient,
	params: { orgId: string; deviceId: string; at: string },
): Promise<void> {
	const machineDevices = coreTable(db, schemaMachineDevices);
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
