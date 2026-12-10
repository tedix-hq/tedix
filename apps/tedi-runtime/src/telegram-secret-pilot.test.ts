/**
 * One pilot tedi's Telegram token moves into its own store, serves from
 * there alone, rotates, restores and exports without its value leaving the
 * object in the clear.
 * Run: `bun run src/telegram-secret-pilot.test.ts`.
 */

import { Database } from "bun:sqlite";
import {
	decryptTediSecret,
	encryptTediSecret,
	generateMasterKey,
} from "@tedix/db/utils/secrets-encryption";
import assert from "node:assert/strict";
import { selectTelegramMessengerConfig } from "./telegram-config";
import {
	handleTelegramSecretPilot,
	ownerLocalTelegramChannel,
	telegramChannelIsCurrent,
} from "./telegram-secret-pilot";

const owner = { orgId: "test-org", tediId: "test-tedi" };
const oldKey = generateMasterKey();
const newKey = generateMasterKey();
const originalToken = `1:${crypto.randomUUID()}`;
const replacementToken = `2:${crypto.randomUUID()}`;
const sharedToken = `shared:${crypto.randomUUID()}`;

const db = new Database(":memory:");
const ctx = {
	id: { toString: () => "object-1" },
	storage: {
		sql: {
			// Like Durable Object SQL, a statement runs when it is issued.
			exec: (query: string, ...values: (string | number | null)[]) => {
				const rows = db.query(query).all(...values);
				return { toArray: () => rows };
			},
		},
		transactionSync: <T>(operation: () => T): T => db.transaction(operation)(),
	},
} as never;
const env = (
	masterKeys: string,
	target = `${owner.orgId}:${owner.tediId}`,
) => ({
	SECRETS_MASTER_KEY: masterKeys,
	TELEGRAM_SECRET_PILOT: target,
	TELEGRAM_BOT_TOKEN: sharedToken,
});

const responses: string[] = [];
async function call(
	body: Record<string, unknown>,
	masterKeys = oldKey,
	overrides: {
		token?: string;
		tediId?: string;
		target?: string;
		trusted?: boolean;
	} = {},
) {
	const response = await handleTelegramSecretPilot(
		new Request("https://fixture.invalid/__admin/telegram-secret-pilot", {
			method: "POST",
			headers: {
				"X-Tedi-Org-Id": owner.orgId,
				"X-Tedi-Id": overrides.tediId ?? owner.tediId,
				"X-Tedix-Admin-Token": overrides.token ?? masterKeys,
				"X-Service-Binding": String(overrides.trusted ?? true),
			},
			body: JSON.stringify(body),
		}),
		ctx,
		env(masterKeys, overrides.target),
	);
	const text = await response.text();
	responses.push(text);
	return {
		status: response.status,
		json: (text.startsWith("{") ? JSON.parse(text) : {}) as Record<
			string,
			unknown
		>,
	};
}
const select = async (masterKeys: string) =>
	selectTelegramMessengerConfig(
		await ownerLocalTelegramChannel(
			(ctx as { storage: never }).storage,
			env(masterKeys),
			owner,
			// A token cached before the cutover is never used.
			{ enabled: true, botToken: "cached-before-cutover" },
		),
		{ TELEGRAM_BOT_TOKEN: sharedToken },
		"slug",
	);

assert.equal(
	(await call({ phase: "status" }, oldKey, { token: "x" })).status,
	403,
);
assert.equal(
	(await call({ phase: "status" }, oldKey, { trusted: false })).status,
	403,
);
assert.equal(
	(await call({ phase: "status" }, oldKey, { tediId: "other-tedi" })).status,
	404,
);
assert.equal(
	(await call({ phase: "status" }, oldKey, { target: "" })).status,
	404,
);

// Before the token is imported the pilot tedi has no bot, not the shared one.
assert.equal(await select(oldKey), null);
assert.deepEqual((await call({ phase: "verify" })).json.error, "no_secret");

const shared = await encryptTediSecret(oldKey, owner.tediId, originalToken);
assert.equal(
	(await call({ phase: "import", sharedCiphertext: shared })).json.revision,
	1,
);
assert.equal(
	(await call({ phase: "import", sharedCiphertext: shared })).json.error,
	"already_imported",
);
assert.equal((await select(oldKey))?.token, originalToken);

// A tenant write arrives encrypted for this tedi and replaces the token.
assert.equal(
	(
		await call({
			phase: "write",
			sharedCiphertext: await encryptTediSecret(
				oldKey,
				owner.tediId,
				replacementToken,
			),
		})
	).json.revision,
	2,
);
assert.equal(
	(
		await call({
			phase: "write",
			sharedCiphertext: await encryptTediSecret(
				oldKey,
				"other-tedi",
				replacementToken,
			),
		})
	).status,
	400,
);
assert.equal((await select(oldKey))?.token, replacementToken);

// Rotation: the new key alone reads the token only after the rewrap.
const window = `${newKey},${oldKey}`;
assert.equal(
	(await call({ phase: "status" }, window)).json.currentKeyOnly,
	false,
);
assert.equal(await select(newKey), null);
assert.equal(
	(await call({ phase: "verify" }, window)).json.error,
	"decryption_failed",
);
assert.deepEqual(
	(({ revision, currentKeyOnly }) => ({ revision, currentKeyOnly }))(
		(await call({ phase: "rotate" }, window)).json,
	),
	{ revision: 3, currentKeyOnly: true },
);
assert.equal((await select(newKey))?.token, replacementToken);

const verified = (await call({ phase: "verify" }, window)).json;
assert.deepEqual(verified.denials, [
	"wrong_owner",
	"wrong_owner",
	"stale_entitlement",
	"expired_entitlement",
	"revision_conflict",
]);
assert.deepEqual(verified.restore, {
	revision: 3,
	matches: true,
	staleCheckpoint: "revision_conflict",
});
assert.deepEqual(
	db
		.query("SELECT name FROM sqlite_master WHERE name LIKE '%restore_probe%'")
		.all(),
	[],
);

// Rollback export is ciphertext for the shared store's scope.
const exported = (await call({ phase: "export" }, newKey)).json;
assert.equal(
	await decryptTediSecret(
		newKey,
		owner.tediId,
		exported.sharedCiphertext as string,
	),
	replacementToken,
);

for (const text of [
	...responses,
	JSON.stringify(db.query("SELECT * FROM agent_telegram_secret").all()),
])
	for (const token of [originalToken, replacementToken])
		assert.ok(!text.includes(token));

// Entering or leaving the pilot reloads cached channel state.
assert.equal(telegramChannelIsCurrent(undefined, false), false);
assert.equal(telegramChannelIsCurrent(null, false), true);
assert.equal(telegramChannelIsCurrent({ botToken: "t" }, false), true);
assert.equal(telegramChannelIsCurrent({ botToken: "t" }, true), false);
assert.equal(telegramChannelIsCurrent(null, true), false);
assert.equal(
	telegramChannelIsCurrent({ tokenAuthority: "owner_local" }, true),
	true,
);
assert.equal(
	telegramChannelIsCurrent({ tokenAuthority: "owner_local" }, false),
	false,
);
console.log("telegram-secret-pilot ok");
