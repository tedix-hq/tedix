/** Launch Tedi — form schema, state and request builders for the creation flow. */

import { asRecord } from "@tedix/api-contract/utils/is-record";
import type { useZodForm } from "@/components/kumo/forms/use-zod-form";
import * as z from "zod";
import { osApi } from "@/lib/api";
import type { TediType } from "@tedix/api-contract/schemas/tedi";

export type CreateTediChannel = "none" | "telegram" | "webchat";
export type TestableChannel = "telegram";
export type TelegramDmPolicy = "pairing" | "open" | "disabled";
export type TelegramGroupPolicy = "open" | "allowlist" | "disabled";

export const TELEGRAM_DM_POLICY_OPTIONS: Array<{
	value: TelegramDmPolicy;
	label: string;
}> = [
	{ value: "pairing", label: "Approve each person (recommended)" },
	{ value: "open", label: "Anyone" },
	{ value: "disabled", label: "Off" },
];

export const TELEGRAM_GROUP_POLICY_OPTIONS: Array<{
	value: TelegramGroupPolicy;
	label: string;
}> = [
	{ value: "open", label: "Anyone in the group" },
	{ value: "allowlist", label: "Only people I list" },
	{ value: "disabled", label: "Off" },
];

export type ValidationResult = {
	valid: boolean;
	botUsername?: string;
	botId?: string;
	error?: string;
};

export type ValidationState = Partial<
	Record<TestableChannel, ValidationResult>
>;

type TelegramPairingHandoff = {
	tediId: string;
	botUsername?: string;
};

export interface LaunchState {
	name: string;
	displayName: string;
	/** Catalog model ref; empty until the catalog resolves an allowed default. */
	model: string;
	channel: CreateTediChannel;
	telegramBotToken: string;
	telegramDmPolicy: TelegramDmPolicy;
	telegramGroupPolicy: TelegramGroupPolicy;
	telegramRequireMention: boolean;
	telegramGroupAllowFrom: string;
	personality: string;
	language: string;
	timezone: string;
}

export const createTediSchema = z.object({
	name: z.string().trim().min(1, "Enter a tedi name."),
	displayName: z.string(),
	model: z.string().min(1, "Choose a model."),
	channel: z.enum(["none", "telegram", "webchat"]),
	telegramBotToken: z.string(),
	telegramDmPolicy: z.enum(["pairing", "open", "disabled"]),
	telegramGroupPolicy: z.enum(["open", "allowlist", "disabled"]),
	telegramRequireMention: z.boolean(),
	telegramGroupAllowFrom: z.string(),
	personality: z.string().trim().max(5000),
	language: z.string().min(1),
	timezone: z.string().min(1),
});

export const INITIAL_STATE: LaunchState = {
	name: "",
	displayName: "",
	// Empty until the contract-backed catalog resolves an allowed default: the
	// launcher must never pre-select a ref it has not verified is selectable.
	model: "",
	channel: "webchat",
	telegramBotToken: "",
	telegramDmPolicy: "pairing",
	telegramGroupPolicy: "open",
	telegramRequireMention: true,
	telegramGroupAllowFrom: "",
	personality: "",
	language: "en",
	timezone: "Europe/Berlin",
};

export async function setSecret(tediId: string, name: string, value: string) {
	await osApi.tediSecrets.set({ tediId, name, value });
}

export function buildRuntimeModelOverrides(model: string) {
	return {
		agents: {
			defaults: {
				model: {
					primary: model,
				},
			},
		},
	};
}

export function parseIdentifierList(value: string): string[] {
	return value
		.split(/[\n,]/)
		.map((item) => item.trim())
		.filter(Boolean);
}

export function buildTelegramConfig(state: LaunchState) {
	return {
		dmPolicy: state.telegramDmPolicy,
		groupPolicy: state.telegramGroupPolicy,
		requireMention: state.telegramRequireMention,
		...(state.telegramGroupPolicy === "allowlist"
			? { groupAllowFrom: parseIdentifierList(state.telegramGroupAllowFrom) }
			: {}),
	};
}

export function buildChannelMetadata(
	state: LaunchState,
	validation: ValidationState,
) {
	const channelInfo =
		state.channel === "telegram" ? validation.telegram : undefined;

	switch (state.channel) {
		case "telegram":
			return {
				telegram: {
					enabled: true,
					...(channelInfo?.valid
						? {
								botUsername: channelInfo.botUsername,
								botId: channelInfo.botId,
							}
						: {}),
				},
			};
		default:
			return undefined;
	}
}

/** Safe fields a duplicate starts from: no memory, secrets, mailbox or channels. */
export function tediDuplicateDefaults(source: TediType) {
	const agents = asRecord(asRecord(source.runtimeOverrides)?.agents);
	const primary = asRecord(asRecord(agents?.defaults)?.model)?.primary;
	return {
		name: `${source.name} copy`,
		displayName: source.displayName ? `${source.displayName} copy` : "",
		personality: source.personality ?? "",
		language: source.language ?? INITIAL_STATE.language,
		timezone: source.timezone ?? INITIAL_STATE.timezone,
		model: typeof primary === "string" ? primary : "",
		toolPolicy: source.toolPolicy ?? undefined,
	};
}

export function modelDenialText(model: {
	deniedBy: { detail: string } | null;
}): string | null {
	return model.deniedBy?.detail ?? null;
}

export type CreateTediForm = ReturnType<
	typeof useZodForm<typeof createTediSchema>
>;
