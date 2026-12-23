import { cmsDb, withCmsCoreStore } from "./core-store";
import {
	readCmsSiteRestoreReceipt,
	type CmsSiteRestoreIdentity,
} from "./cms-site-restore-receipt";
import {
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
import { digestCmsRecoverySqlite } from "./emdash-digest";
import {
	assertCmsSiteRestoreObject,
	cmsSiteRestorePrimary,
} from "./emdash-site-restore-fence";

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
