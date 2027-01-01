import {
	CreateRuleInputSchema,
	UpdateRuleInputSchema,
	ChangeRuleInputSchema,
} from "./rules";
import * as z from "zod";
import { MachineToolCallListCursorSchema } from "./machine-tool-calls";
import { MachineNameSchema } from "./machines";
import { ModelRefSchema } from "./model-catalog";
import {
	ResolveRoutingModeInputSchema,
	RoutingHistoryInputSchema,
	SetRoutingModeInputSchema,
} from "./routing-mode";
import {
	RoutingProfileTargetSchema,
	SetRoutingProfileInputSchema,
} from "./routing-profile";
import { FileSupportRequestSchema, SupportReportSchema } from "./support";
import {
	DecisionCardPreferencesSchema,
	OsAccessibilityPreferencesSchema,
	OsNotificationPreferencesSchema,
	OsUserPreferencesSchema,
} from "./user-settings";

/**
 * Settings a person can read or change by asking the agent in their own
 * private chat (`env.settings`). Every entry maps to one API procedure that
 * checks the person's access itself. Linking computers, granting tools to
 * them, credentials, consent and approval rules are absent on purpose: the
 * person does those on the page.
 */

const tediId = z.uuid();
const versionId = z.string().trim().min(1).max(200);

export const WorkspaceSettingsReadSchema = z.discriminatedUnion("view", [
	z.strictObject({ view: z.literal("profile") }),
	z.strictObject({ view: z.literal("preferences") }),
	z.strictObject({ view: z.literal("models") }),
	z.strictObject({ view: z.literal("new_chat_model") }),
	z.strictObject({ view: z.literal("chat_models") }),
	z.strictObject({ view: z.literal("computers") }),
	z.strictObject({
		view: z.literal("computer_grants"),
		machine: MachineNameSchema.optional(),
	}),
	z.strictObject({
		view: z.literal("computer_calls"),
		machine: MachineNameSchema.optional(),
		includeReads: z.boolean().default(false),
		cursor: MachineToolCallListCursorSchema.optional(),
	}),
	z.strictObject({ view: z.literal("connected_agents") }),
	z.strictObject({ view: z.literal("coding_agents") }),
	z.strictObject({
		view: z.literal("routing"),
		...ResolveRoutingModeInputSchema.shape,
	}),
	z.strictObject({
		view: z.literal("routing_history"),
		workItemId: RoutingHistoryInputSchema.shape.workItemId,
		cursor: RoutingHistoryInputSchema.shape.cursor,
	}),
	z.strictObject({
		view: z.literal("routing_profile"),
		target: RoutingProfileTargetSchema.default({ scope: "organization" }),
	}),
	z.strictObject({ view: z.literal("agent_versions"), tediId }),
	z.strictObject({
		view: z.literal("compare_agent_versions"),
		tediId,
		candidate: versionId,
		base: versionId.optional(),
	}),
	z.strictObject({ view: z.literal("support_requests") }),
]);
export type WorkspaceSettingsRead = z.infer<typeof WorkspaceSettingsReadSchema>;

const preference = OsUserPreferencesSchema.shape;
const card = DecisionCardPreferencesSchema.shape;

/**
 * What a chat may change in a person's preferences: only what is named, the
 * rest stays. Approval rules (`autonomy`, `decideForMe`) are not accepted, so
 * an agent never widens what it may do without asking.
 */
export const WorkspacePreferencesPatchSchema = z
	.strictObject({
		theme: preference.theme,
		density: preference.density,
		locale: preference.locale,
		timezone: preference.timezone,
		accessibility: z
			.strictObject(OsAccessibilityPreferencesSchema.shape)
			.partial(),
		notifications: z
			.strictObject(OsNotificationPreferencesSchema.shape)
			.partial(),
		conversationModelRef: preference.conversationModelRef,
		conversationReasoningEffort: preference.conversationReasoningEffort,
		conversationTediId: preference.conversationTediId,
		suggestNextMessage: preference.suggestNextMessage,
		favoriteModelRefs: preference.favoriteModelRefs,
		decisionCards: z
			.strictObject({
				density: card.density,
				writingStyle: card.writingStyle,
				language: card.language,
				contextItems: card.contextItems,
			})
			.partial(),
	})
	.partial()
	.refine((patch) => Object.keys(patch).length > 0, {
		message: "Name at least one preference to change",
	});
export type WorkspacePreferencesPatch = z.infer<
	typeof WorkspacePreferencesPatchSchema
>;

export const WorkspaceProfileUpdateSchema = z.strictObject({
	name: z.string().trim().min(1).max(100),
});

export const WorkspacePromoteVersionSchema = z.strictObject({
	versionId,
});

/** The approval card shows exactly this text; nothing else is sent. */
export const WorkspaceSupportRequestSchema = z.strictObject({
	...SupportReportSchema.omit({
		origin: true,
		diagnosticRefs: true,
		diagnostics: true,
	}).shape,
	ticketId: FileSupportRequestSchema.shape.ticketId,
	expectedVersion: FileSupportRequestSchema.shape.expectedVersion,
	retest: FileSupportRequestSchema.shape.retest,
});
export type WorkspaceSupportRequest = z.infer<
	typeof WorkspaceSupportRequestSchema
>;

export const WorkspaceSettingsActionSchema = z.discriminatedUnion("operation", [
	z.strictObject({
		operation: z.literal("read"),
		input: WorkspaceSettingsReadSchema,
	}),
	z.strictObject({
		operation: z.literal("updateProfile"),
		input: WorkspaceProfileUpdateSchema,
	}),
	z.strictObject({
		operation: z.literal("updatePreferences"),
		input: WorkspacePreferencesPatchSchema,
	}),
	z.strictObject({
		operation: z.literal("manageRule"),
		input: z.discriminatedUnion("action", [
			CreateRuleInputSchema.extend({ action: z.literal("create") }),
			UpdateRuleInputSchema.extend({ action: z.literal("update") }),
			ChangeRuleInputSchema.extend({ action: z.literal("retire") }),
			ChangeRuleInputSchema.extend({ action: z.literal("restore") }),
		]),
	}),
	z.strictObject({
		operation: z.literal("setRoutingMode"),
		input: SetRoutingModeInputSchema,
	}),
	z.strictObject({
		operation: z.literal("setNewChatModel"),
		input: z.strictObject({
			modelRef: ModelRefSchema.nullable(),
		}),
	}),
	z.strictObject({
		operation: z.literal("setChatModels"),
		input: z
			.strictObject({
				show: z.array(ModelRefSchema).max(50).optional(),
				hide: z.array(ModelRefSchema).max(50).optional(),
			})
			.refine(({ show, hide }) => (show?.length ?? 0) + (hide?.length ?? 0), {
				message: "Name at least one model to show or hide",
			}),
	}),
	z.strictObject({
		operation: z.literal("setRoutingProfile"),
		input: SetRoutingProfileInputSchema,
	}),
	z.strictObject({
		operation: z.literal("promoteAgentVersion"),
		input: WorkspacePromoteVersionSchema,
	}),
	z.strictObject({
		operation: z.literal("requestSupport"),
		input: WorkspaceSupportRequestSchema,
	}),
]);
export type WorkspaceSettingsAction = z.infer<
	typeof WorkspaceSettingsActionSchema
>;
export type WorkspaceSettingsOperation = WorkspaceSettingsAction["operation"];

/**
 * The person approves each of these on its own card in every approval mode.
 * The card's id travels with the call, and the API refuses one without it.
 */
export const APPROVED_SETTINGS_OPERATIONS = [
	"manageRule",
	"setRoutingMode",
	"setNewChatModel",
	"setChatModels",
	"setRoutingProfile",
	"promoteAgentVersion",
	"requestSupport",
] as const satisfies readonly WorkspaceSettingsOperation[];

export const WorkspaceSettingsInputSchema = z.strictObject({
	organizationId: z.string().min(1),
	workspaceId: z.string().min(1),
	/** The sign-in subject of the person who sent the turn. */
	userId: z.string().min(1),
	turnId: z.string().min(1),
	/** The card the person approved, on the call it released. */
	approvalId: z.string().min(1).max(100).optional(),
	action: WorkspaceSettingsActionSchema,
});
export type WorkspaceSettingsInput = z.input<
	typeof WorkspaceSettingsInputSchema
>;

export type WorkspaceSettingsResult =
	| { status: "ok"; value: unknown }
	| { status: "refused"; message: string };
