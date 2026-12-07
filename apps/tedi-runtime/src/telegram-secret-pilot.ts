/**
 * Guarded cutover of one tedi's Telegram bot token to its own store.
 *
 * `TELEGRAM_SECRET_PILOT` names the one `<orgId>:<tediId>` whose token lives
 * only in `DoTelegramSecretStore`. For that tedi the runtime never reads the
 * shared `tedi_secrets` row, a token in the channel config, or the Worker-wide
 * bot token. Every other tedi is untouched.
 *
 * The admin route is the control path the API uses to move the token in and
 * out. Requests and responses carry ciphertext and counters only.
 */

import {
	decryptTediSecret,
	encryptTediSecret,
	splitMasterKeys,
} from "@tedix/db/utils/secrets-encryption";
import {
	isTelegramSecretPilotTarget,
	withoutLegacyTelegramToken,
} from "@tedix/db/utils/telegram-secret-pilot";
import { isServiceBinding, secureEqual } from "@tedix/worker-kit/request-auth";
import { z } from "zod";
import type { SessionObjectiveAccess } from "./session-objective-store-do";
import type { TelegramChannelLike } from "./telegram-config";
import { DoTelegramSecretStore } from "./telegram-secret-store-do";

export const TELEGRAM_SECRET_PILOT_PATH = "/__admin/telegram-secret-pilot";

/** The entitlement the operator's designation admits the pilot tedi under. */
const PILOT_ENTITLEMENT_EPOCH = 1;
const STORE_TABLE = "agent_telegram_secret";
const RESTORE_PROBE_TABLE = "agent_telegram_secret_restore_probe";

interface PilotEnv {
	TELEGRAM_SECRET_PILOT?: string;
	SECRETS_MASTER_KEY?: string;
	GIT_SHA?: string;
}
interface Owner {
	orgId: string;
	tediId: string;
}
type PilotStorage = Pick<DurableObjectStorage, "sql" | "transactionSync">;

/**
 * Whether cached channel state matches how this tedi's token is held now. A
 * tedi that enters or leaves the pilot reloads, so a token cached before the
 * cutover leaves Agent state and a rolled-back tedi reads its config again.
 */
export function telegramChannelIsCurrent(
	channel: TelegramChannelLike | null | undefined,
	pilot: boolean,
): boolean {
	if (channel === undefined) return false;
	if ((channel?.tokenAuthority === "owner_local") !== pilot) return false;
	return !pilot || !channel?.botToken;
}

function access(owner: Owner): SessionObjectiveAccess {
	return {
		...owner,
		entitlementEpoch: PILOT_ENTITLEMENT_EPOCH,
		entitlementExpiresAt: Date.now() + 60_000,
	};
}

function openStore(
	storage: PilotStorage,
	owner: Owner,
	masterKeys: string,
	table = STORE_TABLE,
): DoTelegramSecretStore {
	return new DoTelegramSecretStore(
		{
			sql<T>(
				strings: TemplateStringsArray,
				...values: (string | number | boolean | null)[]
			): T[] {
				return storage.sql
					.exec(
						strings.join("?").replaceAll(STORE_TABLE, table),
						...values.map((value) =>
							typeof value === "boolean" ? Number(value) : value,
						),
					)
					.toArray() as T[];
			},
			transactionSync: (operation) => storage.transactionSync(operation),
		},
		owner,
		masterKeys,
	);
}

/** The store's fixed denial reason, or null for any other failure. */
function denialReason(error: unknown): string | null {
	return (
		(error instanceof Error ? error.message : "").match(
			/^Telegram secret access denied: ([a-z_]+)$/,
		)?.[1] ?? null
	);
}

async function denied(action: () => unknown, reason: string): Promise<string> {
	try {
		await action();
	} catch (error) {
		if (denialReason(error) === reason) return reason;
		throw error;
	}
	throw new Error(`Telegram secret pilot expected ${reason}`);
}

/**
 * The pilot tedi's channel config with its token read from its own store.
 * The token is returned for in-memory use only; callers must not persist it.
 * An unreadable or missing token leaves Telegram off for this tedi.
 */
export async function ownerLocalTelegramChannel(
	storage: PilotStorage,
	env: object,
	owner: Owner,
	cached: TelegramChannelLike | null | undefined,
): Promise<TelegramChannelLike> {
	const channel: TelegramChannelLike = {
		...withoutLegacyTelegramToken(cached ?? {}),
		tokenAuthority: "owner_local",
	};
	const { SECRETS_MASTER_KEY: masterKeys } = env as PilotEnv;
	if (!masterKeys) return channel;
	try {
		const botToken = await openStore(storage, owner, masterKeys).read(
			access(owner),
		);
		return botToken ? { ...channel, botToken } : channel;
	} catch (error) {
		console.warn("[isolate.telegram] owner-local token unavailable", {
			tediId: owner.tediId,
			reason: denialReason(error) ?? "unclassified",
		});
		return channel;
	}
}

const ciphertext = z.string().min(1).max(20_000);
const requestBody = z.discriminatedUnion("phase", [
	z.strictObject({
		phase: z.enum(["status", "rotate", "verify", "export"]),
	}),
	z.strictObject({
		phase: z.enum(["import", "write"]),
		legacyCiphertext: ciphertext,
	}),
]);

/**
 * Whether the stored token decrypts with the first key of the window alone,
 * so older keys can be retired. Null when no token is stored.
 */
async function readableWithCurrentKey(
	storage: PilotStorage,
	owner: Owner,
	masterKeys: string,
): Promise<boolean | null> {
	const currentKey = splitMasterKeys(masterKeys)[0]!;
	try {
		const value = await openStore(storage, owner, currentKey).read(
			access(owner),
		);
		return value === null ? null : true;
	} catch (error) {
		if (denialReason(error) === "decryption_failed") return false;
		throw error;
	}
}

export async function handleTelegramSecretPilot(
	request: Request,
	ctx: Pick<DurableObjectState, "id" | "storage">,
	env: object,
): Promise<Response> {
	const { SECRETS_MASTER_KEY: masterKeys, GIT_SHA } = env as PilotEnv;
	if (
		!isServiceBinding(request.headers) ||
		!masterKeys ||
		!(await secureEqual(request.headers.get("X-Tedix-Admin-Token"), masterKeys))
	)
		return new Response("Forbidden", { status: 403 });
	if (request.method !== "POST")
		return new Response("Method Not Allowed", { status: 405 });

	const orgId = request.headers.get("X-Tedi-Org-Id");
	const tediId = request.headers.get("X-Tedi-Id");
	if (!orgId || !tediId || !isTelegramSecretPilotTarget(env, orgId, tediId))
		return new Response("Not Found", { status: 404 });

	const parsed = requestBody.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return new Response("Invalid phase", { status: 400 });
	const body = parsed.data;
	const owner = { orgId, tediId };
	const storage = ctx.storage;
	const receipt = {
		ok: true,
		phase: body.phase,
		objectId: ctx.id.toString(),
		deployedSha: GIT_SHA,
	};
	const refuse = (error: string, status = 409) =>
		Response.json({ ok: false, phase: body.phase, error }, { status });

	try {
		const store = openStore(storage, owner, masterKeys);
		const current = store.checkpoint(access(owner));
		const revision = current?.revision ?? 0;

		if (body.phase === "status")
			return Response.json({
				...receipt,
				revision,
				hasSecret: current !== null,
				currentKeyOnly: await readableWithCurrentKey(
					storage,
					owner,
					masterKeys,
				),
			});

		if (body.phase === "import") {
			if (current) return refuse("already_imported");
			return Response.json({
				...receipt,
				revision: await store.importLegacy(
					access(owner),
					body.legacyCiphertext,
				),
			});
		}

		if (body.phase === "write") {
			let value: string;
			try {
				value = await decryptTediSecret(
					masterKeys,
					tediId,
					body.legacyCiphertext,
				);
			} catch {
				return refuse("invalid_ciphertext", 400);
			}
			return Response.json({
				...receipt,
				revision: await store.write(access(owner), value, revision),
			});
		}

		if (!current) return refuse("no_secret");

		if (body.phase === "rotate")
			return Response.json({
				...receipt,
				revision: await store.rewrap(access(owner), revision),
				currentKeyOnly: await readableWithCurrentKey(
					storage,
					owner,
					masterKeys,
				),
			});

		const value = await store.read(access(owner));
		if (value === null) return refuse("no_secret");

		if (body.phase === "export")
			return Response.json({
				...receipt,
				revision,
				legacyCiphertext: await encryptTediSecret(masterKeys, tediId, value),
			});

		// verify: each denial leaves the stored row unchanged.
		const denials = [
			await denied(
				() => store.read({ ...access(owner), orgId: `wrong:${orgId}` }),
				"wrong_owner",
			),
			await denied(
				() => store.read({ ...access(owner), tediId: `wrong:${tediId}` }),
				"wrong_owner",
			),
			await denied(
				() =>
					store.read({
						...access(owner),
						entitlementEpoch: PILOT_ENTITLEMENT_EPOCH - 1,
					}),
				"stale_entitlement",
			),
			await denied(
				() => store.read({ ...access(owner), entitlementExpiresAt: 0 }),
				"expired_entitlement",
			),
			await denied(
				() => store.write(access(owner), value, revision - 1),
				"revision_conflict",
			),
		];

		// Restore the checkpoint into an empty stand-in for a replacement object.
		storage.sql.exec(`DROP TABLE IF EXISTS ${RESTORE_PROBE_TABLE}`);
		try {
			const replacement = openStore(
				storage,
				owner,
				splitMasterKeys(masterKeys)[0]!,
				RESTORE_PROBE_TABLE,
			);
			const staleCheckpoint = await denied(
				() => replacement.restore(access(owner), current, revision + 1),
				"revision_conflict",
			);
			await replacement.restore(access(owner), current, revision);
			const restored = await replacement.read(access(owner));
			if (
				restored !== value ||
				store.checkpoint(access(owner))?.ciphertext !== current.ciphertext
			)
				throw new Error("Telegram secret pilot restore mismatch");
			return Response.json({
				...receipt,
				revision,
				denials,
				restore: { revision, matches: true, staleCheckpoint },
				currentKeyOnly: true,
			});
		} finally {
			storage.sql.exec(`DROP TABLE IF EXISTS ${RESTORE_PROBE_TABLE}`);
		}
	} catch (error) {
		const reason = denialReason(error);
		if (reason) return refuse(reason);
		throw error;
	}
}
