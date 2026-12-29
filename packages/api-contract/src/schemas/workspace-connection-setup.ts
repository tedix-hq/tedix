import * as z from "zod";

/**
 * What a private workspace chat may read and propose about the organization's
 * accounts, installed apps and tools, as the person who sent the message.
 * Apps, tools and accounts are named the way the person sees them, so an
 * approval card says what will change. Keys, secrets, sign-in, consent,
 * grants and tool rules have no action here.
 */
const name = z.string().trim().min(1).max(200);
const page = {
	query: z.string().trim().max(200).optional(),
	offset: z.number().int().min(0).default(0),
};
const connectionScope = z.enum(["organization", "personal"]);

const actions = {
	accounts: z.strictObject({
		connectionScope: connectionScope.default("organization"),
		providerId: name.optional(),
		needsAttention: z.boolean().optional(),
		...page,
	}),
	apps: z.strictObject(page),
	tools: z.strictObject({ app: name, ...page }),
	readTool: z.strictObject({
		app: name,
		tool: name,
		args: z.record(z.string(), z.json()).default({}),
	}),
	serverStatus: z.strictObject({ app: name }),
	catalog: z.strictObject({ ...page, noSignIn: z.boolean().optional() }),
	secretNames: z.strictObject({ app: name.optional() }),
	setTool: z.strictObject({ app: name, tool: name, enabled: z.boolean() }),
	setAppAvailability: z.strictObject({ app: name, enabled: z.boolean() }),
	renameAccount: z.strictObject({
		providerId: name,
		connectionScope,
		currentLabel: name,
		label: z.string().trim().min(1).max(100),
	}),
	installApp: z.strictObject({ catalogApp: name }),
};

export const WorkspaceConnectionSetupActionSchema = z.discriminatedUnion(
	"action",
	[
		actions.accounts.extend({ action: z.literal("accounts") }),
		actions.apps.extend({ action: z.literal("apps") }),
		actions.tools.extend({ action: z.literal("tools") }),
		actions.readTool.extend({ action: z.literal("readTool") }),
		actions.serverStatus.extend({ action: z.literal("serverStatus") }),
		actions.catalog.extend({ action: z.literal("catalog") }),
		actions.secretNames.extend({ action: z.literal("secretNames") }),
		actions.setTool.extend({ action: z.literal("setTool") }),
		actions.setAppAvailability.extend({
			action: z.literal("setAppAvailability"),
		}),
		actions.renameAccount.extend({ action: z.literal("renameAccount") }),
		actions.installApp.extend({ action: z.literal("installApp") }),
	],
);
export type WorkspaceConnectionSetupAction = z.infer<
	typeof WorkspaceConnectionSetupActionSchema
>;

export const WorkspaceConnectionSetupInputSchema = z.strictObject({
	organizationId: z.string().min(1),
	workspaceId: z.string().min(1),
	userId: z.string().min(1),
	turnId: z.string().min(1),
	call: WorkspaceConnectionSetupActionSchema,
});
export type WorkspaceConnectionSetupInput = z.input<
	typeof WorkspaceConnectionSetupInputSchema
>;

/** `refused` means nothing was changed; a thrown error leaves that unknown. */
export type WorkspaceConnectionSetupResult =
	| { status: "ok"; result: unknown }
	| { status: "refused"; message: string };
