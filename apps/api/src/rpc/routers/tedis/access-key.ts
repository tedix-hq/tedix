import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { getManagementClient } from "@tedix/auth/client";
import { rotateTediAccessKey } from "@tedix/auth/tedi-identity";
import { requireStepUp } from "../../step-up";
import {
	releaseTediRuntimeLease,
	tryAcquireTediRuntimeLease,
} from "@tedix/db/queries/tedi-runtime-leases";
import {
	getTediSecret,
	upsertTediAccessKeySecrets,
} from "@tedix/db/queries/tedi-secrets";
import {
	decryptTediSecret,
	encryptTediSecret,
} from "@tedix/db/utils/secrets-encryption";
import { invalidateConfig } from "@tedix/provisioning";
import { sleep } from "@tedix/worker-kit/sleep";
import { ROTATION_LEASE_NAME } from "../../../jobs/tedi-access-key-rotation";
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
import { requireOrgId } from "../../org-scope";
import { refreshTediRuntimeSecrets } from "./identity-provisioning";

/** Normal rotations take a second or two; an abandoned lease frees itself. */
const LEASE_TTL_MS = 60_000;
const LEASE_WAIT_MS = 15_000;
const LEASE_POLL_MS = 250;
/**
 * A runtime isolate decides to rotate from a key it read earlier, so its call
 * can arrive after another isolate's rotation finished. A key this young
 * already answers that call.
 */
const RECENT_ROTATION_MS = 2 * 60_000;

async function readStoredAccessKey(context: BaseContext, tediId: string) {
	const [key, keyId] = await Promise.all([
		getTediSecret(context.db, tediId, "DESCOPE_ACCESS_KEY"),
		getTediSecret(context.db, tediId, "DESCOPE_ACCESS_KEY_ID"),
	]);
	return { key, keyId };
}

/**
 * Rotate a tedi's Descope access key.
 *
 * Step-up gated. The rotation returns a live credential for the worker's own
 * identity, so a hijacked owner session can mint itself a tedi's key and keep
 * acting as that worker long after the session is cut off.
 *
 * Simultaneous calls mint one key: each takes the lease the daily job uses, and
 * a call that finds the stored key already replaced returns that key instead.
 */
export const rotateAccessKeyProcedure = authedTedisOs.rotateAccessKey
	.use(AUTHZ.tedisAppsWrite)
	.handler(async ({ input, context }) => {
		const tedi = await requireTediAccess(context, input.tediId);
		requireStepUp(context, "Rotating a tedi access key");
		const masterKey = context.env.SECRETS_MASTER_KEY;

		if (!masterKey) {
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"SECRETS_MASTER_KEY is not configured",
			);
		}

		if (
			!context.env.DESCOPE_MANAGEMENT_KEY ||
			!context.env.DESCOPE_PROJECT_ID
		) {
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Descope management is not configured",
			);
		}

		if (!tedi.descopeUserId) {
			throw createError(
				ErrorCodes.CONFLICT,
				"This tedi does not have a Descope identity yet",
			);
		}

		const before = await readStoredAccessKey(context, tedi.id);
		const lease = {
			tediId: tedi.id,
			name: ROTATION_LEASE_NAME,
			owner: crypto.randomUUID(),
		};
		const waitUntil = Date.now() + LEASE_WAIT_MS;
		let leased = false;
		let oldKeyId: string | undefined;
		let rotation: Awaited<ReturnType<typeof rotateTediAccessKey>>;
		try {
			for (;;) {
				leased = await tryAcquireTediRuntimeLease(context.db, {
					...lease,
					ttlMs: LEASE_TTL_MS,
				});
				const { key, keyId } = await readStoredAccessKey(context, tedi.id);
				const storedKeyId =
					keyId &&
					(await decryptTediSecret(masterKey, tedi.id, keyId.encryptedValue));
				const replaced =
					key?.encryptedValue !== before.key?.encryptedValue ||
					// A person asking again after a finished rotation gets a new key.
					(!context.user &&
						key !== undefined &&
						Date.now() - Date.parse(key.updatedAt) < RECENT_ROTATION_MS);
				if (replaced && storedKeyId) {
					return {
						success: true,
						message:
							"Another request just rotated this Descope access key; the new key is already stored.",
						descopeKeyId: storedKeyId,
						oldKeyDeactivated: false,
						runtimeRefreshed: false,
					};
				}
				if (leased) {
					oldKeyId = storedKeyId;
					break;
				}
				if (Date.now() >= waitUntil) {
					throw createError(
						ErrorCodes.CONFLICT,
						"Another rotation of this access key is still running; retry shortly",
					);
				}
				await sleep(LEASE_POLL_MS);
			}

			try {
				rotation = await rotateTediAccessKey(getManagementClient(context.env), {
					slug: tedi.slug ?? tedi.id,
					descopeUserId: tedi.descopeUserId,
					oldKeyId,
					tediId: tedi.id,
				});
			} catch (error) {
				console.warn(
					`[Tedis] Descope access key rotation failed for ${tedi.id}`,
					{ exception: safeExceptionTopology(error) },
				);
				throw createError(
					ErrorCodes.BAD_GATEWAY,
					"Descope access key rotation failed",
				);
			}

			const [encryptedAccessKey, encryptedAccessKeyId] = await Promise.all([
				encryptTediSecret(masterKey, tedi.id, rotation.cleartext),
				encryptTediSecret(masterKey, tedi.id, rotation.descopeKeyId),
			]);
			await upsertTediAccessKeySecrets(context.db, {
				tediId: tedi.id,
				encryptedAccessKey,
				encryptedAccessKeyId,
			});
		} finally {
			// Waiting calls only need the stored key, not the runtime refresh below.
			if (leased) {
				await releaseTediRuntimeLease(context.db, lease).catch(() => undefined);
			}
		}

		let runtimeRefreshed = false;
		try {
			runtimeRefreshed = await refreshTediRuntimeSecrets(context, tedi);
		} catch (error) {
			console.warn(
				`[Tedis] Failed to refresh runtime after access key rotation for ${tedi.id}`,
				{ exception: safeExceptionTopology(error) },
			);
			const provConfig = getProvisioningConfig(tedi, context.env);
			if (provConfig) {
				const p = invalidateConfig(provConfig).catch(() => {});
				if (context.waitUntil) context.waitUntil(p);
			}
		}

		const { actorId, actorType } = auditActor(context);
		await emitAuditEvent(context.db, {
			organizationId: requireOrgId(context),
			actorId,
			actorType,
			action: "tedi.auth.rotate_access_key",
			resourceType: "tedi",
			resourceId: tedi.id,
			metadata: {
				descopeUserId: tedi.descopeUserId,
				descopeKeyId: rotation.descopeKeyId,
				oldKeyIdPresent: Boolean(oldKeyId),
				oldKeyDeactivated: rotation.oldKeyDeactivated,
				runtimeRefreshed,
			},
		}).catch((err) => {
			console.error(
				"[Tedis] Failed to emit audit event for tedi.auth.rotate_access_key",
				{ exception: safeExceptionTopology(err) },
			);
		});

		const runtimeStatus = runtimeRefreshed
			? "Descope access key rotated and runtime refreshed."
			: "Descope access key rotated. The runtime will pick up the new key on its next config load.";
		const oldKeyWarning = rotation.oldKeyDeactivated
			? ""
			: " Deactivation of the previous key could not be confirmed.";

		return {
			success: true,
			message: runtimeStatus + oldKeyWarning,
			descopeKeyId: rotation.descopeKeyId,
			oldKeyDeactivated: rotation.oldKeyDeactivated,
			runtimeRefreshed,
		};
	});
