import {
	activateCmsSiteAfterMedia,
	type getCmsSiteBySlug,
} from "@tedix/db/queries/cms-sites/records";
import {
	type CmsMediaRepairIntent,
	repairCmsMediaResource,
} from "../../services/cms-media-resources";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { type BaseContext, createError, ErrorCodes } from "../orpc";

export async function ensureCmsMedia(
	env: BaseContext["env"],
	site: { id: string; slug: string },
	intent: CmsMediaRepairIntent,
) {
	try {
		return await repairCmsMediaResource(env, site.slug, intent, site.id);
	} catch (error) {
		console.error(
			"cms_media_provisioning_failed",
			{ siteId: site.id, intent },
			error,
		);
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			"CMS media provisioning failed; try again",
			error,
		);
	}
}

export async function auditCmsSiteInsertion(
	context: BaseContext,
	site: { id: string; organizationId: string; slug: string },
	action: "cms.site.created" | "cms.site.registered",
) {
	const actor = auditActor(context);
	await emitAuditEvent(context.db, {
		organizationId: site.organizationId,
		actorId: actor.actorId,
		actorType: actor.actorType,
		action,
		resourceType: "cms_site",
		resourceId: site.id,
		metadata: { slug: site.slug },
	});
}

/** Media creation starts only after the exact non-serving site is registered. */
export async function provisionAndActivateCmsSite(
	context: BaseContext,
	site: NonNullable<Awaited<ReturnType<typeof getCmsSiteBySlug>>>,
) {
	await ensureCmsMedia(context.env, site, "create");
	const active = await activateCmsSiteAfterMedia(context.db, {
		siteId: site.id,
		slug: site.slug,
	});
	if (!active)
		throw createError(
			ErrorCodes.CONFLICT,
			"CMS site activation was denied by deprovision or restore state",
		);
	return active;
}
