/**
 * Per-tedi Telegram channel selection for the agent runtime.
 *
 * Each tedi has its own bot: the token lives in that tedi's secret store and
 * the channel configuration controls whether the bot is enabled and supplies
 * its username. A tedi without an enabled bot token has Telegram off.
 *
 * NOTE: `TelegramChannelConfig` has no per-tedi webhook-secret field, so the
 * `X-Telegram-Bot-Api-Secret-Token` verification secret comes from the
 * Worker-wide `TELEGRAM_WEBHOOK_SECRET` (a shared secret_token value is valid
 * across multiple bots — each bot's `setWebhook` registers the same token).
 */

import type { TelegramTurnPolicyConfig } from "./telegram-turn-policy";

export interface TelegramChannelLike extends TelegramTurnPolicyConfig {
	enabled?: boolean;
	botToken?: string;
	botUsername?: string;
	/**
	 * Set by the runtime for a tedi whose token lives only in its own store
	 * (`telegram-secret-pilot.ts`).
	 */
	tokenAuthority?: "owner_local";
}

export interface TelegramWebhookEnv {
	TELEGRAM_WEBHOOK_SECRET?: string;
}

export interface TelegramSelection {
	token: string;
	/** Webhook secret_token to verify, when configured. */
	secretToken?: string;
	/** Bot @username for mention detection; falls back to the tedi slug. */
	userName: string;
}

export function selectTelegramMessengerConfig(
	telegram: TelegramChannelLike | undefined,
	env: TelegramWebhookEnv,
	slug: string,
): TelegramSelection | null {
	if (!telegram?.enabled || !telegram.botToken) return null;
	const webhookSecret = env.TELEGRAM_WEBHOOK_SECRET;
	return {
		token: telegram.botToken,
		...(webhookSecret ? { secretToken: webhookSecret } : {}),
		userName: telegram.botUsername || slug,
	};
}
