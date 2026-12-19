import { useMutation } from "@tanstack/react-query";
import { useMemo } from "react";
import type { ChannelsConfig } from "@tedix/api-contract/schemas/tedi-config";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import {
	dmPolicySchema,
	type LiveChannelsValues,
	type ManagedChannel,
} from "./tedi-settings-channel-values";
import { recordValue } from "./tedi-settings-config";

const CHANNEL_LABELS: Record<ManagedChannel, string> = {
	telegram: "Telegram",
};

/** One allowlist entry per line; blank lines are ignored. */
function parseAllowFrom(text: string): string[] {
	return text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
}

function allowFromText(value: unknown): string {
	return Array.isArray(value)
		? value.filter((entry) => typeof entry === "string").join("\n")
		: "";
}

function liveChannelValues(channelsValue: unknown): LiveChannelsValues {
	const telegram = recordValue(recordValue(channelsValue).telegram);
	const groupPolicy = telegram.groupPolicy;
	return {
		telegram: {
			enabled: telegram.enabled === true,
			botToken: "",
			// The runtime treats saved pairing policies as allowlist.
			dmPolicy: dmPolicySchema.safeParse(telegram.dmPolicy).data ?? "allowlist",
			allowFrom: allowFromText(telegram.allowFrom),
			groupPolicy:
				groupPolicy === "disabled" || groupPolicy === "open"
					? groupPolicy
					: "allowlist",
			groupAllowFrom: allowFromText(telegram.groupAllowFrom),
			requireMention: telegram.requireMention !== false,
		},
	};
}

export function useTediSettingsChannels(
	tediId: string,
	tedi: { data?: { channels?: unknown } },
	invalidateTedi: () => Promise<unknown>,
) {
	const channelValues = useMemo(
		() => liveChannelValues(tedi.data?.channels),
		[tedi.data?.channels],
	);
	const saveChannels = useMutation({
		mutationFn: async (value: LiveChannelsValues) => {
			if (!tedi.data) throw new Error("Tedi settings are unavailable");
			const current = recordValue(tedi.data.channels);
			const nextChannels = {
				...current,
				telegram: {
					...recordValue(current.telegram),
					enabled: value.telegram.enabled,
					dmPolicy: value.telegram.dmPolicy,
					allowFrom: parseAllowFrom(value.telegram.allowFrom),
					groupPolicy: value.telegram.groupPolicy,
					groupAllowFrom: parseAllowFrom(value.telegram.groupAllowFrom),
					requireMention: value.telegram.requireMention,
				},
			} as ChannelsConfig;

			await osApi.tedis.update({ tediId, channels: nextChannels });
			const issues: string[] = [];
			const secretWrites = [
				{ name: "TELEGRAM_BOT_TOKEN", value: value.telegram.botToken },
			]
				.filter(({ value }) => value.length > 0)
				.map(({ name, value }) =>
					osApi.tediSecrets.set({ tediId, name, value }),
				);
			const secretResults = await Promise.allSettled(secretWrites);
			const failedSecrets = secretResults.filter(
				(result) => result.status === "rejected",
			).length;
			if (failedSecrets)
				issues.push(
					`${failedSecrets} credential ${failedSecrets === 1 ? "write" : "writes"} failed`,
				);

			const policyResults = await Promise.allSettled(
				(["telegram"] as const).map((channel) =>
					osApi.tedis.updateChannelConfig({
						tediId,
						channel,
						config: {
							enabled: value[channel].enabled,
							dmPolicy: value[channel].dmPolicy,
							allowFrom: parseAllowFrom(value[channel].allowFrom),
							groupPolicy: value[channel].groupPolicy,
							groupAllowFrom: parseAllowFrom(value[channel].groupAllowFrom),
							requireMention: value[channel].requireMention,
						},
					}),
				),
			);
			const failedPolicies = policyResults.filter(
				(result) => result.status === "rejected",
			).length;
			if (failedPolicies)
				issues.push(
					`${failedPolicies} live channel ${failedPolicies === 1 ? "policy" : "policies"} did not save`,
				);
			try {
				await osApi.tedis.syncConfig({ tediId });
			} catch {
				issues.push("runtime config sync did not finish");
			}
			return issues;
		},
		onSuccess: async (issues) => {
			await invalidateTedi();
			if (issues.length) {
				toast.warning(
					`Channels saved with partial outcomes: ${issues.join("; ")}`,
				);
			} else {
				toast.success("Channels saved and synced");
			}
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Channel metadata did not save")),
	});

	const testChannelToken = useMutation({
		mutationFn: ({
			channel,
			token,
		}: {
			channel: ManagedChannel;
			token: string;
		}) => osApi.tedis.testChannelToken({ tediId, channel, token }),
		onSuccess: (result, { channel }) => {
			const label = CHANNEL_LABELS[channel];
			if (result.valid) {
				toast.success(
					`${label} credential is valid${result.botUsername ? ` for @${result.botUsername}` : ""}`,
				);
			} else {
				toast.error(result.error ?? `${label} credential is invalid`);
			}
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Credential validation failed")),
	});

	return {
		channelValues,
		saveChannels,
		testChannelToken,
	};
}
