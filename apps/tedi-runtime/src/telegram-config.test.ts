/**
 * Regression for per-tedi Telegram channel selection (isolate runtime).
 * Only an enabled per-tedi bot with a token activates Telegram.
 * Run: `bun run src/telegram-config.test.ts`.
 */

import assert from "node:assert/strict";
import { selectTelegramMessengerConfig } from "./telegram-config";

const SLUG = "ceo";

{
	const sel = selectTelegramMessengerConfig(
		{ enabled: true, botToken: "ceo-bot-123:ABC", botUsername: "ceo_tedi_bot" },
		{ TELEGRAM_WEBHOOK_SECRET: "whsec" },
		SLUG,
	);
	assert.equal(sel?.token, "ceo-bot-123:ABC");
	assert.equal(sel?.userName, "ceo_tedi_bot");
	assert.equal(sel?.secretToken, "whsec");
}

// Without botUsername the tedi slug is the mention name.
assert.equal(
	selectTelegramMessengerConfig(
		{ enabled: true, botToken: "ceo-bot-123:ABC" },
		{},
		SLUG,
	)?.userName,
	SLUG,
);

// A disabled bot or a missing token leaves Telegram off.
assert.equal(
	selectTelegramMessengerConfig(
		{ enabled: false, botToken: "ceo-bot-123:ABC" },
		{},
		SLUG,
	),
	null,
);
assert.equal(selectTelegramMessengerConfig({ enabled: true }, {}, SLUG), null);
assert.equal(selectTelegramMessengerConfig(undefined, {}, SLUG), null);
