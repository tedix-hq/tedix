import {
	cmsDb,
	cmsQueryDb,
	withCmsCoreStore,
	withFreshCmsCoreStore,
} from "./core-store";
import { durableObjectIdFromName } from "@tedix/worker-kit/durable-objects";
import { publishedFallback } from "./published-fallback";
import {
	readCmsSiteRestoreReceipt,
	type CmsSiteRestoreIdentity,
} from "./cms-site-restore-receipt";
import { CmsRestoreFenceUnavailableError } from "./tenant-restore-permit-queries";
import {
	closeCmsRestoreFence,
	countCmsRestoreAdministrativePermitsForSite,
	getCmsRestoreFenceState,
} from "@tedix/db/queries/cms-restore-fences/fences";
import { readRecoveryAuthority } from "./cms-recovery-authority";
import {
	isCmsRecoveryControl,
	isCmsRecoveryManifest,
} from "./cms-recovery-manifest";
import { cmsRecoveryPrefix } from "./cms-recovery-storage";
import { type Env } from "./env";
import type { EmDashContext } from "./emdash-site-drill-identity";
import type { EmDashDB } from "./emdash-db";
import type { PermitContext } from "./emdash-permits";
import { digestCmsRecoverySqlite } from "./emdash-digest";

function cmsSiteRestorePrimary(
	object: EmDashContext,
):
	| Pick<EmDashDB, "scheduleCmsSiteRestore" | "restartCmsSiteRestore">
	| undefined {
	return (object.ctx.storage as DurableObjectStorage & { primary?: EmDashDB })
		.primary;
}

function assertCmsSiteRestoreObject(
	object: EmDashContext,
	identity: CmsSiteRestoreIdentity,
): void {
	const env = object.env;
	if (
		object.ctx.id.toString() !==
		durableObjectIdFromName(env.DB_DO, env, identity.slug).toString()
	)
		throw new Error("CMS restore Durable Object identity mismatch");
}

/** Serialize epoch closure with real writes, never with durable permit rows.
 * A caller callback can await before dispatching a provider write. Keeping
 * its promise here prevents the close from overtaking that dispatch. */
export async function closeCmsSiteRestoreFence(
	object: PermitContext,
	input: CmsSiteRestoreIdentity,
): Promise<boolean> {
	return withFreshCmsCoreStore(
		object.env,
		async () => {
			assertCmsSiteRestoreObject(object, input);
			const primary = (
				object.ctx.storage as DurableObjectStorage & { primary?: EmDashDB }
			).primary;
			if (primary) return await primary.closeCmsSiteRestoreFence(input);
			const key = JSON.stringify([
				input.siteId,
				input.slug,
				input.generation,
				input.captureId,
			]);
			if (object.state.closingRestore) {
				if (object.state.closingRestore.key !== key)
					throw new CmsRestoreFenceUnavailableError();
				return await object.state.closingRestore.result;
			}
			const result = (async () => {
				await publishedFallback(object.env, input.slug).publishedFallback(
					input.slug,
					{
						action: "block",
						token: `restore:${input.generation}`,
					},
				);
				await Promise.all([...object.state.activeWrites]);
				return await closeCmsRestoreFence(cmsQueryDb(object.env), input);
			})();
			object.state.closingRestore = { key, result };
			try {
				return await result;
			} finally {
				object.state.closingRestore = undefined;
			}
		},
		(promise) => object.ctx.waitUntil(promise),
	);
}

/** A one-shot provider schedule: an unacknowledged intent is never retried. */
export async function scheduleCmsSiteRestore(
	object: EmDashContext,
	input: CmsSiteRestoreIdentity & {
		bookmark: string;
		expectedDatabaseDigest: string;
		direction: "target" | "undo";
	},
): Promise<{ undoBookmark: string }> {
	return withCmsCoreStore(
		object.env,
		async () => {
			assertCmsSiteRestoreObject(object, input);
			const primary = cmsSiteRestorePrimary(object);
			if (primary) return primary.scheduleCmsSiteRestore(input);
			const env = object.env;
			const db = cmsDb(env);
			const [fence, permits, receipt, authority] = await Promise.all([
				getCmsRestoreFenceState(db, input),
				countCmsRestoreAdministrativePermitsForSite(db, input.siteId),
				readCmsSiteRestoreReceipt(env.RECOVERY_STORAGE, input),
				readRecoveryAuthority(env as Env, input.slug),
			]);
			if (
				fence.fence?.generation !== input.generation ||
				fence.fence.captureId !== input.captureId ||
				fence.fence.restoreEpoch === null ||
				permits !== 0 ||
				!receipt ||
				receipt.receipt.phase !==
					(input.direction === "target"
						? "target-schedule-intent"
						: "undo-schedule-intent") ||
				(input.direction === "undo" && receipt.receipt.mode !== "roundtrip") ||
				!receipt.receipt.undoCaptureId ||
				authority?.siteId !== input.siteId ||
				authority.bundle.version !== receipt.receipt.bundle.version ||
				authority.bundle.etag !== receipt.receipt.bundle.etag
			)
				throw new Error("CMS restore schedule authority changed");
			const sourceCaptureId =
				input.direction === "target"
					? input.captureId
					: receipt.receipt.undoCaptureId;
			const captureIdentity = { ...input, captureId: sourceCaptureId };
			const [controlObject, manifestObject] = await Promise.all([
				env.RECOVERY_STORAGE.get(
					`${cmsRecoveryPrefix(input.siteId, sourceCaptureId)}control.json`,
				),
				env.RECOVERY_STORAGE.get(
					`${cmsRecoveryPrefix(input.siteId, sourceCaptureId)}manifest.json`,
				),
			]);
			const control = controlObject ? await controlObject.json() : null;
			const manifest = manifestObject ? await manifestObject.json() : null;
			if (
				!isCmsRecoveryControl(control, captureIdentity) ||
				control.state !== "verified" ||
				!isCmsRecoveryManifest(manifest, captureIdentity) ||
				manifest.version !== 2 ||
				Date.now() >= Date.parse(manifest.retainUntil) ||
				(input.direction === "target"
					? manifest.bookmark !== input.bookmark
					: receipt.receipt.undoBookmark !== input.bookmark) ||
				manifest.bundle.version !== receipt.receipt.bundle.version ||
				manifest.bundle.etag !== receipt.receipt.bundle.etag
			)
				throw new Error("CMS restore schedule capture changed");
			const expectedCurrentDigest =
				input.direction === "target"
					? await (async () => {
							const undo = await env.RECOVERY_STORAGE.get(
								`${cmsRecoveryPrefix(input.siteId, receipt.receipt.undoCaptureId!)}manifest.json`,
							);
							const value = undo ? await undo.json() : null;
							const undoIdentity = {
								...input,
								captureId: receipt.receipt.undoCaptureId!,
							};
							if (
								!isCmsRecoveryManifest(value, undoIdentity) ||
								value.version !== 2
							)
								throw new Error("CMS restore undo capture unavailable");
							return value.databaseDigest;
						})()
					: receipt.receipt.databaseDigest;
			if (
				!expectedCurrentDigest ||
				input.expectedDatabaseDigest !== expectedCurrentDigest
			)
				throw new Error("CMS restore current digest unavailable");
			const result = await object.ctx.blockConcurrencyWhile(async () => {
				try {
					if (
						digestCmsRecoverySqlite(object.ctx.storage.sql) !==
						expectedCurrentDigest
					)
						throw new Error("CMS restore current database changed");
					const undoBookmark =
						await object.ctx.storage.onNextSessionRestoreBookmark(
							input.bookmark,
						);
					return { ok: true as const, undoBookmark };
				} catch (error) {
					return { ok: false as const, error };
				}
			});
			if (!result.ok) throw result.error;
			if (!result.undoBookmark)
				throw new Error("CMS restore schedule acknowledgement unavailable");
			return { undoBookmark: result.undoBookmark };
		},
		(promise) => object.ctx.waitUntil(promise),
	);
}

/** Abort the old session only after the schedule acknowledgement is durable. */
export async function restartCmsSiteRestore(
	object: EmDashContext,
	input: CmsSiteRestoreIdentity & { direction: "target" | "undo" },
): Promise<void> {
	return withCmsCoreStore(
		object.env,
		async () => {
			assertCmsSiteRestoreObject(object, input);
			const primary = cmsSiteRestorePrimary(object);
			if (primary) return primary.restartCmsSiteRestore(input);
			const env = object.env;
			const [state, receipt] = await Promise.all([
				getCmsRestoreFenceState(cmsDb(env), input),
				readCmsSiteRestoreReceipt(env.RECOVERY_STORAGE, input),
			]);
			if (
				state.fence?.generation !== input.generation ||
				state.fence.captureId !== input.captureId ||
				receipt?.receipt.phase !==
					(input.direction === "target"
						? "target-scheduled"
						: "undo-scheduled") ||
				!receipt.receipt.undoBookmark ||
				(input.direction === "undo" && !receipt.receipt.redoBookmark)
			)
				throw new Error("CMS restore restart authority changed");
			object.ctx.abort();
		},
		(promise) => object.ctx.waitUntil(promise),
	);
}
