import {
	createMachineDevice,
	getMachineDevice,
	listMachineDevices,
	revokeMachineDevice,
} from "@tedix/db/queries/machine-devices";
import { getMemberNameByUserId } from "@tedix/db/queries/member-reads";
import { getOrganizationDescopeTenantId } from "@tedix/db/queries/organizations/records";
import {
	disconnectMachineDevice,
	machineDeviceKeyHash,
	newMachineDeviceKey,
	toMachineDevice,
} from "../../services/machine-devices";
import { withOrg } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { machinesOs } from "./machines-implementer";
import { verifiedActiveUserMembership } from "./work-items-user-membership";

/** A signed-in person of the organization, not a tedi or an agent. */
async function machineDevicePerson(context: BaseContext, orgId: string) {
	if (
		context.tediId ||
		context.externalAgentPrincipalId ||
		context.authType !== "user" ||
		typeof context.user?.sub !== "string"
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Linked Macs are managed only by a signed-in member of the organization",
		);
	const membership = await verifiedActiveUserMembership(
		context,
		orgId,
		"active",
		"Managing linked Macs",
	);
	return {
		subject: context.user.sub,
		userId: membership.userId,
		admin: membership.role === "owner" || membership.role === "admin",
	};
}

export const listDevicesProcedure = machinesOs.listDevices
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler requires a signed-in active member of the organization",
			},
			"mcp:work.read",
		),
	)
	.use(withOrg)
	.handler(async ({ context }) => {
		const orgId = context.organizationId;
		const person = await machineDevicePerson(context, orgId);
		const rows = await listMachineDevices(context.db, { orgId });
		return {
			organization: {
				id: orgId,
				descopeTenantId:
					(await getOrganizationDescopeTenantId(context.db, orgId)) ?? null,
			},
			devices: rows.map((row) =>
				toMachineDevice(
					row,
					person.admin || row.linkedByUserId === person.userId,
				),
			),
		};
	});

export const linkDeviceProcedure = machinesOs.linkDevice
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler requires a signed-in active member of the organization",
			},
			"mcp:work.write",
		),
	)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const person = await machineDevicePerson(context, orgId);
		const email =
			typeof context.user?.email === "string" ? context.user.email : null;
		const linkedByName =
			(await getMemberNameByUserId(context.db, orgId, person.subject)) ?? email;
		const key = newMachineDeviceKey();
		const row = await createMachineDevice(context.db, {
			id: crypto.randomUUID(),
			orgId,
			name: input.name,
			keyHash: await machineDeviceKeyHash(key),
			ownerAccount: `user:${person.userId}`,
			linkedByUserId: person.userId,
			linkedByName: linkedByName?.slice(0, 200) ?? null,
			linkedAt: new Date().toISOString(),
		});
		return {
			organizationId: orgId,
			device: toMachineDevice(row, true),
			key,
		};
	});

export const revokeDeviceProcedure = machinesOs.revokeDevice
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler lets only the member who linked the Mac, or an owner or admin, revoke it",
			},
			"mcp:work.write",
		),
	)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const person = await machineDevicePerson(context, orgId);
		const row = await getMachineDevice(context.db, {
			orgId,
			deviceId: input.deviceId,
		});
		if (!row || row.revokedAt)
			throw createError(ErrorCodes.NOT_FOUND, "No such linked computer");
		if (!person.admin && row.linkedByUserId !== person.userId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the person who linked this computer, or an owner or admin, may revoke it",
			);
		const revokedAt = new Date().toISOString();
		if (
			!(await revokeMachineDevice(context.db, {
				orgId,
				deviceId: row.id,
				deviceName: row.name,
				revokedByUserId: person.userId,
				at: revokedAt,
			}))
		)
			throw createError(ErrorCodes.NOT_FOUND, "No such linked computer");
		await disconnectMachineDevice(context.env, {
			orgId,
			machineName: row.name,
		});
		return { deviceId: row.id, revokedAt };
	});
