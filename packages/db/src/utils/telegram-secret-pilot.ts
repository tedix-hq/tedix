export const TELEGRAM_SECRET_NAME = "TELEGRAM_BOT_TOKEN";

/**
 * Channel config never holds a Telegram bot token: the token lives in
 * `tedi_secrets` or, for the pilot tedi, in its own store.
 */
export function withoutTelegramToken<T extends object>(config: T): T {
	const rest = { ...config } as T & {
		botToken?: unknown;
		bot_token?: unknown;
		token?: unknown;
	};
	delete rest.botToken;
	delete rest.bot_token;
	delete rest.token;
	return rest;
}

export function isTelegramSecretPilotTarget(
	env: object,
	orgId?: string | null,
	tediId?: string | null,
): boolean {
	const { TELEGRAM_SECRET_PILOT: target } = env as {
		TELEGRAM_SECRET_PILOT?: string;
	};
	return !!orgId && !!tediId && target === `${orgId}:${tediId}`;
}
