/**
 * API side of the owner-local Telegram token pilot.
 *
 * `TELEGRAM_SECRET_PILOT` names the one `<orgId>:<tediId>` whose Telegram bot
 * token lives in that tedi's own store (apps/tedi-runtime,
 * `telegram-secret-pilot.ts`). For that tedi a token write goes to the store
 * and leaves no copy or hint in `tedi_secrets`; an operator moves the existing
 * token across with the steps below. Only ciphertext crosses to the runtime.
 */

import {
	TelegramSecretPilotRuntimeReceiptSchema,
	type TelegramSecretPilotReceipt,
} from "@tedix/api-contract/schemas/tedi-runtime-diagnostics";
import {
	deleteTediSecret,
	getTediSecret,
	upsertTediSecret,
} from "@tedix/db/queries/tedi-secrets";
import { encryptTediSecret } from "@tedix/db/utils/secrets-encryption";
import {
	isTelegramSecretPilotTarget,
	TELEGRAM_SECRET_NAME,
} from "@tedix/db/utils/telegram-secret-pilot";
import { invalidateConfig } from "@tedix/provisioning";
import * as z from "zod";
import { auditActor, emitAuditEvent } from "../../audit-helpers";
import {
	AUTHZ,
	authedTedisOs,
	type BaseContext,
	createError,
	ErrorCodes,
	getProvisioningConfig,
	requireTediAccess,
} from "./helpers";
import { assertPlatformAdminOrServiceBinding } from "./rebind";
import { agentAdminFetch, type AgentAdminFetchFailure } from "./runtime-admin";

interface PilotTedi {
	id: string;
	slug: string | null;
	organizationId: string;
}
type RuntimeStep =
	| { phase: "status" | "rotate" | "verify" | "export" }
	| { phase: "import" | "write"; sharedCiphertext: string };

const RuntimeRefusalSchema = z.object({
	error: z.enum([
		"already_imported",
		"no_secret",
		"invalid_ciphertext",
		"wrong_owner",
		"invalid_entitlement",
		"expired_entitlement",
		"stale_entitlement",
		"revision_conflict",
		"invalid_secret",
		"encryption_failed",
		"decryption_failed",
	]),
});

/** Keep the runtime's approved fields; name a failure by its fixed code only. */
export function pilotReceiptFromAdminFetch(
	result:
		| { ok: boolean; status: number; json: unknown }
		| { error: string; failure: AgentAdminFetchFailure },
) {
	if ("error" in result)
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			`Telegram secret pilot unavailable: ${result.failure}`,
		);
	if (!result.ok) {
		const refusal = RuntimeRefusalSchema.safeParse(result.json);
		throw createError(
			result.status === 409 ? ErrorCodes.CONFLICT : ErrorCodes.BAD_GATEWAY,
			`Telegram secret pilot refused: runtime ${result.status} ${
				refusal.success ? refusal.data.error : "unclassified"
			}`,
		);
	}
	const parsed = TelegramSecretPilotRuntimeReceiptSchema.safeParse(result.json);
	if (!parsed.success)
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			"Telegram secret pilot returned an unexpected payload",
		);
	return parsed.data;
}

/** What the operator sees: the runtime's ciphertext never leaves the API. */
export function operatorReceipt(
	{
		sharedCiphertext: _internal,
		...step
	}: ReturnType<typeof pilotReceiptFromAdminFetch>,
	phase: TelegramSecretPilotReceipt["phase"],
	sharedCopyPresent: boolean,
): TelegramSecretPilotReceipt {
	return { ...step, phase, sharedCopyPresent };
}

async function runtimeStep(
	context: BaseContext,
	tedi: PilotTedi,
	body: RuntimeStep,
) {
	return pilotReceiptFromAdminFetch(
		await agentAdminFetch(context, tedi, "/__admin/telegram-secret-pilot", {
			method: "POST",
			body,
			timeoutMs: 10_000,
		}),
	);
}

function masterKey(context: BaseContext): string {
	const key = context.env.SECRETS_MASTER_KEY;
	if (!key)
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"Secrets encryption not configured. SECRETS_MASTER_KEY is missing.",
		);
	return key;
}

/** Drop the edge Worker's cached config, which may hold the shared copy. */
function forgetResolvedConfig(context: BaseContext, tedi: PilotTedi): void {
	const config = getProvisioningConfig(tedi, context.env);
	if (!config) return;
	const job = invalidateConfig(config).catch(() => false);
	context.waitUntil?.(job);
}

async function removeSharedCopy(
	context: BaseContext,
	tedi: PilotTedi,
): Promise<boolean> {
	const shared = await getTediSecret(context.db, tedi.id, TELEGRAM_SECRET_NAME);
	const removed = shared
		? await deleteTediSecret(context.db, shared.id)
		: false;
	forgetResolvedConfig(context, tedi);
	return removed;
}

/** One row per token move: the tedi, the phase and counters, never the token. */
function auditPilotPhase(
	context: BaseContext,
	tedi: PilotTedi,
	phase: Extract<
		TelegramSecretPilotReceipt["phase"],
		"migrate" | "retire" | "rollback"
	>,
	metadata: {
		revision?: number;
		sharedCopyPresent: boolean;
		removed?: boolean;
	},
): Promise<void> {
	const actor = auditActor(context);
	return emitAuditEvent(context.db, {
		organizationId: tedi.organizationId,
		actorId: actor.actorId,
		actorType: actor.actorType,
		action: `tedi.telegram_secret_pilot.${phase}`,
		resourceType: "tedi",
		resourceId: tedi.id,
		metadata: {
			...actor.actorMetadata,
			name: TELEGRAM_SECRET_NAME,
			phase,
			...metadata,
		},
	});
}

/**
 * Store a new token in the pilot tedi's own store. The retire step removes
 * the original shared copy after verifying a restore with the current key.
 */
export async function writePilotTelegramToken(
	context: BaseContext,
	tedi: PilotTedi,
	value: string,
): Promise<{ revision: number }> {
	const { revision } = await runtimeStep(context, tedi, {
		phase: "write",
		sharedCiphertext: await encryptTediSecret(
			masterKey(context),
			tedi.id,
			value,
		),
	});
	if (revision === undefined)
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			"Telegram secret pilot returned an unexpected payload",
		);
	return { revision };
}

/**
 * Run one operator phase for the designated pilot tedi. Migrate, retire and
 * rollback each write one audit row naming the tedi and the phase.
 */
export async function runPilotPhase(
	context: BaseContext,
	tedi: PilotTedi,
	phase: TelegramSecretPilotReceipt["phase"],
): Promise<TelegramSecretPilotReceipt> {
	const shared = await getTediSecret(context.db, tedi.id, TELEGRAM_SECRET_NAME);
	const receipt = (
		step: Awaited<ReturnType<typeof runtimeStep>>,
		sharedCopyPresent: boolean,
	) => operatorReceipt(step, phase, sharedCopyPresent);

	if (phase === "status" || phase === "rotate" || phase === "verify")
		return receipt(
			await runtimeStep(context, tedi, { phase }),
			shared !== undefined,
		);

	if (phase === "migrate") {
		if (!shared)
			throw createError(
				ErrorCodes.CONFLICT,
				"The shared secret store holds no Telegram token to migrate",
			);
		const imported = await runtimeStep(context, tedi, {
			phase: "import",
			sharedCiphertext: shared.encryptedValue,
		});
		await auditPilotPhase(context, tedi, phase, {
			revision: imported.revision,
			sharedCopyPresent: true,
		});
		return receipt(imported, true);
	}

	if (phase === "retire") {
		const verified = await runtimeStep(context, tedi, { phase: "verify" });
		if (verified.currentKeyOnly !== true || !verified.restore?.matches)
			throw createError(
				ErrorCodes.CONFLICT,
				"Verify owner-local recovery before retiring the shared copy",
			);
		const removed = await removeSharedCopy(context, tedi);
		await auditPilotPhase(context, tedi, phase, {
			revision: verified.revision,
			sharedCopyPresent: false,
			removed,
		});
		return receipt(verified, false);
	}

	const exported = await runtimeStep(context, tedi, { phase: "export" });
	if (!exported.sharedCiphertext)
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			"Telegram secret pilot returned an unexpected payload",
		);
	await upsertTediSecret(
		context.db,
		tedi.id,
		TELEGRAM_SECRET_NAME,
		exported.sharedCiphertext,
		null,
		null,
	);
	forgetResolvedConfig(context, tedi);
	await auditPilotPhase(context, tedi, phase, {
		revision: exported.revision,
		sharedCopyPresent: true,
	});
	return receipt(exported, true);
}

export const runTelegramSecretPilotProcedure =
	authedTedisOs.runTelegramSecretPilot
		.use(AUTHZ.platformAdmin)
		.handler(
			async ({ input, context }): Promise<TelegramSecretPilotReceipt> => {
				assertPlatformAdminOrServiceBinding(context);
				const tedi = await requireTediAccess(context, input.tediId);
				if (
					!isTelegramSecretPilotTarget(
						context.env,
						tedi.organizationId,
						tedi.id,
					)
				)
					throw createError(
						ErrorCodes.NOT_FOUND,
						"This tedi is not the designated Telegram secret pilot",
					);
				return runPilotPhase(context, tedi, input.phase);
			},
		);
