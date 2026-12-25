import * as z from "zod";
import {
	MACHINE_STORED_TOOL_NAMES,
	StoredMachineToolNameSchema,
} from "./machine-tool-names";

/**
 * The readable name a runner reports for its machine. The pattern is published
 * in the tool's JSON schema, where readers compile it without the `u` flag, so
 * it lists the control characters as code points instead of `\p{Cc}`.
 */
export const MachineNameSchema = z
	.string()
	.trim()
	.min(1)
	.max(100)
	.regex(
		/^[^\u0000-\u001f\u007f-\u009f]+$/,
		"A machine name cannot hold control characters",
	);

/** What a health report may list; names this server does not know are ignored on read. */
export const ReportedMachineToolsSchema = z
	.array(z.string().trim().min(1).max(64))
	.max(32);

/** A device key: handed out once when a Mac is linked, never shown again. */
export const MACHINE_DEVICE_KEY_PREFIX = "tdxdev_";
export const MachineDeviceKeySchema = z
	.string()
	.regex(/^tdxdev_[A-Za-z0-9_-]{43}$/, "Not a device key");
/** The claim of a linked Mac whose device was revoked starts with this. */
export const MACHINE_DEVICE_REVOKED_MESSAGE = "This Mac's link was revoked";

/** Who linked a Mac, and when. */
export const MachineDeviceLinkSchema = z.object({
	deviceId: z.uuid(),
	linkedBy: z.object({
		userId: z.string().min(1).max(200),
		name: z.string().max(200).nullable(),
	}),
	linkedAt: z.iso.datetime(),
});

/** A Mac linked to the organization from the signed-in Desktop app. */
export const MachineDeviceSchema = MachineDeviceLinkSchema.extend({
	name: MachineNameSchema,
	lastSeenAt: z.iso.datetime().nullable(),
	/** The caller may revoke it: they linked it, or they are an owner or admin. */
	canRevoke: z.boolean(),
});
export type MachineDevice = z.infer<typeof MachineDeviceSchema>;

export const ListMachineDevicesResultSchema = z.object({
	/** Identifiers of the authenticated organization that owns these devices. */
	organization: z
		.object({
			id: z.string().min(1).max(200),
			descopeTenantId: z.string().min(1).max(200).nullable(),
		})
		.optional(),
	devices: z.array(MachineDeviceSchema).max(500),
});

export const LinkMachineDeviceInputSchema = z.object({
	name: MachineNameSchema.describe(
		"The Mac's name. A name another linked Mac uses gets a number added",
	),
});

export const LinkMachineDeviceResultSchema = z.object({
	organizationId: z.string().min(1).max(200),
	device: MachineDeviceSchema,
	/** Shown only in this answer; the runner sends it with every claim. */
	key: MachineDeviceKeySchema,
});

export const RevokeMachineDeviceInputSchema = z.object({
	deviceId: z.uuid(),
});

export const RevokeMachineDeviceResultSchema = z.object({
	deviceId: z.uuid(),
	revokedAt: z.iso.datetime(),
});

export const DesktopRoutesSchema = z
	.array(
		z.object({
			executor: z.string().min(1).max(64),
			capability: z.enum(["browser", "computer-use"]),
		}),
	)
	.max(100);

export const MachineSchema = z.object({
	desktopRoutes: DesktopRoutesSchema.optional(),
	machineName: MachineNameSchema,
	/** Present for a Mac linked from the Desktop app. */
	device: MachineDeviceLinkSchema.optional(),
	/** The agents this machine's runners start, such as `codex`. */
	executors: z.array(z.string().min(1).max(64)).max(100),
	lastSeenAt: z.iso.datetime(),
	/** Null until runners report their version. */
	cliVersion: z.string().min(1).max(64).nullable(),
	machineTools: z
		.array(StoredMachineToolNameSchema)
		.max(MACHINE_STORED_TOOL_NAMES.length),
	online: z.boolean(),
});
export type Machine = z.infer<typeof MachineSchema>;

export const ListMachinesResultSchema = z.object({
	machines: z.array(MachineSchema),
});
