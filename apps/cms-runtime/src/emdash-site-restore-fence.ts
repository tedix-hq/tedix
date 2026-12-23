import { closeCmsRestoreFence } from "@tedix/db/queries/cms-restore-fences/fences";
import { durableObjectIdFromName } from "@tedix/worker-kit/durable-objects";
import type { CmsSiteRestoreIdentity } from "./cms-site-restore-receipt";
import { cmsQueryDb, withFreshCmsCoreStore } from "./core-store";
import type { EmDashDB } from "./emdash-db";
import type { PermitContext } from "./emdash-permits";
import type { EmDashContext } from "./emdash-site-drill-identity";
import { publishedFallback } from "./published-fallback";
import { CmsRestoreFenceUnavailableError } from "./tenant-restore-permit-queries";

export function cmsSiteRestorePrimary(
	object: EmDashContext,
):
	| Pick<
			EmDashDB,
			| "closeCmsSiteRestoreFence"
			| "scheduleCmsSiteRestore"
			| "restartCmsSiteRestore"
	  >
	| undefined {
	return (object.ctx.storage as DurableObjectStorage & { primary?: EmDashDB })
		.primary;
}

export function assertCmsSiteRestoreObject(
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
			const primary = cmsSiteRestorePrimary(object);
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
