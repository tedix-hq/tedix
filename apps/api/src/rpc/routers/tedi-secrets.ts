/**
 * oRPC Tedi Secrets Router
 * Encrypted secrets management for per-tedi API keys and credentials
 *
 * Uses the same HKDF + AES-256-GCM encryption as org/app secrets,
 * but with tedi-scoped key derivation.
 */

import { implement } from "@orpc/server";
import { tediSecretsContract } from "@tedix/api-contract/contracts/tedi-secrets";
import {
	deleteTediSecret as deleteTediSecretQuery,
	getTediSecret,
	getTediSecretById,
	listTediSecrets as listTediSecretsQuery,
	upsertTediSecret,
} from "@tedix/db/queries/tedi-secrets";
import {
	decryptTediSecret,
	encryptTediSecret,
	generateSecretHint,
} from "@tedix/db/utils/secrets-encryption";
import { buildRuntimeUrl } from "@tedix/db/utils/tedi-routing";
import {
	isTelegramSecretPilotTarget,
	TELEGRAM_SECRET_NAME,
} from "@tedix/db/utils/telegram-secret-pilot";
import { buildProvisioningConfig, invalidateConfig } from "@tedix/provisioning";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { requireTediAccess, type TediAccessPolicy } from "../tedi-access";
import { writePilotTelegramToken } from "./tedis/telegram-secret-pilot";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";

const tediSecretsOs = implement(tediSecretsContract).$context<BaseContext>();
const authedOs = tediSecretsOs.use(withAuth);

// =============================================================================
// HELPERS
// =============================================================================

const CHANNEL_RUNTIME_SECRETS = new Set(["TELEGRAM_BOT_TOKEN"]);

const MODEL_RUNTIME_SECRETS = new Set([
	"OPENAI_API_KEY",
	"AZURE_OPENAI_RESOURCE",
	"AZURE_OPENAI_BASE_URL",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"CLOUDFLARE_AI_GATEWAY_API_KEY",
	"CF_AI_GATEWAY_ACCOUNT_ID",
	"CF_AI_GATEWAY_GATEWAY_ID",
	"CF_AI_GATEWAY_MODEL",
]);

function shouldRefreshRuntimeForSecret(name: string): boolean {
	return CHANNEL_RUNTIME_SECRETS.has(name) || MODEL_RUNTIME_SECRETS.has(name);
}

/**
 * Secrets are tenant-bound; only the human `platform-admin` role reaches
 * another organization's tedi. Platform API keys, M2M tokens and
 * `platform:admin` tedis are deliberately confined to their own tenant here.
 */
export const TEDI_SECRETS_TEDI_ACCESS: TediAccessPolicy = {
	scope: "organization",
	missingOrganizationCode: "FORBIDDEN",
	platformAuthority: "platform-admin-role",
};

/**
 * Fire-and-forget runtime refresh for a tedi Worker.
 * Invalidates resolve cache after secret changes. Agent-runtime credential
 * refresh is handled by runtime config reload paths; there is no gateway process
 * to restart.
 */
function refreshTediRuntime(
	tedi: {
		slug: string | null;
	},
	env: CloudflareEnv,
	waitUntil?: (promise: Promise<unknown>) => void,
	options?: { refreshRuntime?: boolean },
): void {
	if (options?.refreshRuntime === false) return;
	const workerUrl = buildRuntimeUrl({ slug: tedi.slug }, platformDomain(env));
	if (!workerUrl) return;
	const config = buildProvisioningConfig(
		workerUrl,
		{
			ENVIRONMENT: env.ENVIRONMENT,
			TEDI_DEV_BASE_URL: env.TEDI_DEV_BASE_URL,
		},
		env.TEDI_SERVICE,
	);
	const job = (async () => {
		await invalidateConfig(config).catch(() => false);
	})();
	if (waitUntil) waitUntil(job);
}

/** Records the change without the value or its hint. */
function auditTediSecret(
	context: BaseContext,
	tedi: { id: string; organizationId: string },
	action: "tedi.secret.set" | "tedi.secret.copied" | "tedi.secret.deleted",
	metadata: { name: string; keyVersion: number; sourceTediId?: string },
): Promise<void> {
	const actor = auditActor(context);
	return emitAuditEvent(context.db, {
		organizationId: tedi.organizationId,
		actorId: actor.actorId,
		actorType: actor.actorType,
		action,
		resourceType: "tedi",
		resourceId: tedi.id,
		metadata: { ...actor.actorMetadata, ...metadata },
	});
}

function getMasterKey(env: CloudflareEnv): string {
	const masterKey = (env as { SECRETS_MASTER_KEY?: string }).SECRETS_MASTER_KEY;
	if (!masterKey) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"Secrets encryption not configured. SECRETS_MASTER_KEY is missing.",
		);
	}
	return masterKey;
}

// =============================================================================
// PROCEDURES
// =============================================================================

export const listTediSecrets = authedOs.list
	.use(AUTHZ.secretsRead)
	.handler(async ({ input, context }) => {
		const tedi = await requireTediAccess(
			context,
			input.tediId,
			TEDI_SECRETS_TEDI_ACCESS,
		);
		const ownerLocal = isTelegramSecretPilotTarget(
			context.env,
			tedi.organizationId,
			tedi.id,
		);
		const secrets = (await listTediSecretsQuery(context.db, tedi.id)).filter(
			(secret) => !ownerLocal || secret.name !== TELEGRAM_SECRET_NAME,
		);
		return {
			data: secrets,
			pagination: {
				limit: secrets.length,
				offset: 0,
				total: secrets.length,
				hasMore: false,
			},
		};
	});

export const setTediSecret = authedOs.set
	.use(AUTHZ.secretsWrite)
	.handler(async ({ input, context }) => {
		const tedi = await requireTediAccess(
			context,
			input.tediId,
			TEDI_SECRETS_TEDI_ACCESS,
		);
		const userId =
			(context as BaseContext & { user?: { sub: string } }).user?.sub ?? null;
		if (
			input.name === TELEGRAM_SECRET_NAME &&
			isTelegramSecretPilotTarget(context.env, tedi.organizationId, tedi.id)
		) {
			// The pilot tedi keeps this token in its own store: no shared row, no hint.
			const { revision } = await writePilotTelegramToken(
				context,
				tedi,
				input.value,
			);
			await auditTediSecret(context, tedi, "tedi.secret.set", {
				name: input.name,
				keyVersion: revision,
			});
			const now = new Date().toISOString();
			return {
				id: `owner-local:${tedi.id}`,
				name: input.name,
				hint: null,
				keyVersion: revision,
				createdBy: userId,
				createdAt: now,
				updatedAt: now,
			};
		}
		const masterKey = getMasterKey(context.env);

		const encryptedValue = await encryptTediSecret(
			masterKey,
			input.tediId,
			input.value,
		);
		const hint = generateSecretHint(input.value);

		const secret = await upsertTediSecret(
			context.db,
			input.tediId,
			input.name,
			encryptedValue,
			hint,
			userId,
		);
		await auditTediSecret(context, tedi, "tedi.secret.set", {
			name: secret.name,
			keyVersion: secret.keyVersion,
		});

		// Refresh runtime config after provider changes.
		refreshTediRuntime(tedi, context.env, context.waitUntil, {
			refreshRuntime: shouldRefreshRuntimeForSecret(input.name),
		});

		return {
			id: secret.id,
			name: secret.name,
			hint: secret.hint,
			keyVersion: secret.keyVersion,
			createdBy: secret.createdBy,
			createdAt: secret.createdAt,
			updatedAt: secret.updatedAt,
		};
	});

export const copyTediSecret = authedOs.copy
	.use(AUTHZ.secretsWrite)
	.handler(async ({ input, context }) => {
		const sourceTedi = await requireTediAccess(
			context,
			input.sourceTediId,
			TEDI_SECRETS_TEDI_ACCESS,
		);
		const targetTedi = await requireTediAccess(
			context,
			input.tediId,
			TEDI_SECRETS_TEDI_ACCESS,
		);
		if (
			input.name === TELEGRAM_SECRET_NAME &&
			[sourceTedi, targetTedi].some((tedi) =>
				isTelegramSecretPilotTarget(context.env, tedi.organizationId, tedi.id),
			)
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"The owner-local Telegram token cannot be copied between tedis",
			);
		const source = await getTediSecret(context.db, sourceTedi.id, input.name);
		if (!source)
			throw createError(ErrorCodes.NOT_FOUND, "Source secret not found");

		const masterKey = getMasterKey(context.env);
		const plaintext = await decryptTediSecret(
			masterKey,
			input.sourceTediId,
			source.encryptedValue,
		);
		const encryptedValue = await encryptTediSecret(
			masterKey,
			input.tediId,
			plaintext,
		);
		const userId =
			(context as BaseContext & { user?: { sub: string } }).user?.sub ?? null;
		const secret = await upsertTediSecret(
			context.db,
			input.tediId,
			input.name,
			encryptedValue,
			generateSecretHint(plaintext),
			userId,
		);
		await auditTediSecret(context, targetTedi, "tedi.secret.copied", {
			name: secret.name,
			keyVersion: secret.keyVersion,
			sourceTediId: sourceTedi.id,
		});

		refreshTediRuntime(targetTedi, context.env, context.waitUntil, {
			refreshRuntime: shouldRefreshRuntimeForSecret(input.name),
		});
		return {
			id: secret.id,
			name: secret.name,
			hint: secret.hint,
			keyVersion: secret.keyVersion,
			createdBy: secret.createdBy,
			createdAt: secret.createdAt,
			updatedAt: secret.updatedAt,
		};
	});

export const deleteTediSecretProcedure = authedOs.delete
	.use(AUTHZ.secretsWrite)
	.handler(async ({ input, context }) => {
		const tedi = await requireTediAccess(
			context,
			input.tediId,
			TEDI_SECRETS_TEDI_ACCESS,
		);

		// Verify secret belongs to this tedi
		const existing = await getTediSecretById(context.db, input.secretId);
		if (!existing) throw createError(ErrorCodes.NOT_FOUND, "Secret not found");
		if (existing.tediId !== input.tediId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Secret does not belong to this tedi",
			);
		if (
			existing.name === TELEGRAM_SECRET_NAME &&
			isTelegramSecretPilotTarget(context.env, tedi.organizationId, tedi.id)
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"Use the Telegram pilot retire step to remove the shared copy",
			);

		const deleted = await deleteTediSecretQuery(context.db, input.secretId);
		if (deleted)
			await auditTediSecret(context, tedi, "tedi.secret.deleted", {
				name: existing.name,
				keyVersion: existing.keyVersion,
			});

		// Refresh runtime config after provider credential removal.
		refreshTediRuntime(tedi, context.env, context.waitUntil, {
			refreshRuntime: shouldRefreshRuntimeForSecret(existing.name),
		});

		return { success: deleted };
	});

export const tediSecretsContractRouter = authedOs.router({
	list: listTediSecrets,
	set: setTediSecret,
	copy: copyTediSecret,
	delete: deleteTediSecretProcedure,
});
