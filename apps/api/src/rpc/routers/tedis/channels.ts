/**
 * Tedis Router — Channel helpers (test token, channel config)
 */

import { updateTedi } from "@tedix/db/queries/tedis";
import { readBytesCapped } from "@tedix/worker-kit/capped-body";
import { AUTHZ, authedTedisOs, requireTediAccess } from "./helpers";

type ChannelType = "telegram" | "signal" | "voice";

const TELEGRAM_TEST_TIMEOUT_MS = 10_000;
const TELEGRAM_TEST_MAX_RESPONSE_BYTES = 64 * 1024;

export async function validateChannelToken(
	channel: ChannelType,
	token: string,
) {
	try {
		if (channel === "telegram") {
			const [botId, secret = ""] = token.split(":", 2);
			const signal = AbortSignal.timeout(TELEGRAM_TEST_TIMEOUT_MS);
			const res = await fetch(
				`https://api.telegram.org/bot${encodeURIComponent(botId ?? "")}:${encodeURIComponent(secret)}/getMe`,
				{ signal },
			);
			if (!res.ok) {
				void res.body?.cancel().catch(() => undefined);
				const invalidToken = res.status === 401 || res.status === 404;
				return {
					valid: false,
					error: invalidToken ? "Invalid token" : "Connection failed",
				};
			}
			const bytes = await readBytesCapped(
				res,
				TELEGRAM_TEST_MAX_RESPONSE_BYTES,
				signal,
			);
			if (bytes === null) {
				void res.body?.cancel().catch(() => undefined);
				return { valid: false, error: "Connection failed" };
			}
			const json = JSON.parse(new TextDecoder().decode(bytes)) as {
				ok: boolean;
				result?: { username?: string; id?: number };
			};
			if (json.ok && json.result) {
				return {
					valid: true,
					botUsername: json.result.username,
					botId:
						json.result.id !== undefined ? String(json.result.id) : undefined,
				};
			}
			return {
				valid: false,
				error: "Invalid token",
			};
		}

		if (channel === "signal") {
			const e164Regex = /^\+[1-9]\d{1,14}$/;
			if (e164Regex.test(token)) {
				return {
					valid: true,
					botUsername: token,
				};
			}
			return {
				valid: false,
				error:
					"Invalid E.164 phone number format (expected +<country><number>)",
			};
		}

		return { valid: false, error: "Unsupported channel" };
	} catch (error) {
		const errorClass = error instanceof Error ? error.name : typeof error;
		console.warn("[Tedis] Channel token test failed", { channel, errorClass });
		return {
			valid: false,
			error:
				errorClass === "TimeoutError"
					? "Connection timed out"
					: "Connection failed",
		};
	}
}

export const testChannelTokenProcedure = authedTedisOs.testChannelToken
	.use(AUTHZ.tedisAppsWrite)
	.handler(async ({ input, context }) => {
		await requireTediAccess(context, input.tediId);
		return validateChannelToken(input.channel, input.token);
	});

export const validateChannelTokenProcedure = authedTedisOs.validateChannelToken
	.use(AUTHZ.tedisAppsWrite)
	.handler(async ({ input }) =>
		validateChannelToken(input.channel, input.token),
	);

export const updateChannelConfigProcedure = authedTedisOs.updateChannelConfig
	.use(AUTHZ.tedisAppsWrite)
	.handler(async ({ input, context }) => {
		const tedi = await requireTediAccess(context, input.tediId);

		// Read current channels config (Drizzle mode: "json" auto-deserializes)
		const currentChannels = (tedi.channels ?? {}) as Record<
			string,
			Record<string, unknown>
		>;
		const channelKey = input.channel;

		// Security: strip keys that must only live in encrypted secrets
		const FORBIDDEN_KEYS = new Set([
			"botToken",
			"bot_token",
			"token",
			"appToken",
			"signingSecret",
		]);
		for (const key of Object.keys(input.config as Record<string, unknown>)) {
			if (FORBIDDEN_KEYS.has(key)) {
				delete (input.config as Record<string, unknown>)[key];
			}
		}

		// Merge new config into existing channel config (deep merge for groups)
		const currentChannelConfig = (currentChannels[channelKey] ?? {}) as Record<
			string,
			unknown
		>;
		const configUpdate = input.config as Record<string, unknown>;
		const mergedChannelConfig: Record<string, unknown> = {
			...currentChannelConfig,
		};
		// Deep merge keys that contain per-entry configs (groups, guilds, channels)
		const DEEP_MERGE_KEYS = new Set(["groups", "guilds", "channels"]);
		for (const [key, value] of Object.entries(configUpdate)) {
			if (value === undefined) continue;
			if (
				DEEP_MERGE_KEYS.has(key) &&
				typeof value === "object" &&
				value !== null &&
				typeof mergedChannelConfig[key] === "object" &&
				mergedChannelConfig[key] !== null
			) {
				const existing = mergedChannelConfig[key] as Record<
					string,
					Record<string, unknown>
				>;
				const incoming = value as Record<string, Record<string, unknown>>;
				const merged: Record<string, Record<string, unknown>> = { ...existing };
				for (const [entryId, entryConfig] of Object.entries(incoming)) {
					merged[entryId] = { ...existing[entryId], ...entryConfig };
				}
				mergedChannelConfig[key] = merged;
			} else {
				mergedChannelConfig[key] = value;
			}
		}

		const updatedChannels = {
			...currentChannels,
			[channelKey]: mergedChannelConfig,
		};

		const updateData: Record<string, unknown> = {
			channels: updatedChannels,
		};
		await updateTedi(
			context.db,
			input.tediId,
			updateData as Parameters<typeof updateTedi>[2],
		);

		return {
			success: true,
			message: `${input.channel} config updated`,
		};
	});
