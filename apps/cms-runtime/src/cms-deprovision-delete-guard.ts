import { getCmsDeprovisionOperation } from "@tedix/db/queries/cms-deprovision-operations";
import { getCmsSiteBySlug } from "@tedix/db/queries/cms-sites/records";
import { cmsQueryDb } from "./core-store";
import type { Env } from "./env";
import { CMS_SITE_ID_HEADER, jsonResponse } from "./internal-admin-http";

/** A service credential alone cannot authorize deletion of a slug-owned resource.
 * The Workflow pins the immutable site ID after draining mutations and pausing
 * the canonical site; only that exact running receipt can reach a provider. */
export async function cmsDeprovisionDeleteGuard(
	env: Env,
	request: Request,
	slug: string,
): Promise<Response | null> {
	const siteId = request.headers.get(CMS_SITE_ID_HEADER);
	if (!siteId) {
		return jsonResponse(
			{ ok: false, success: false, error: "CMS site ID required" },
			{ status: 400 },
		);
	}
	try {
		const db = cmsQueryDb(env);
		const site = await getCmsSiteBySlug(db, slug);
		if (!site || site.id !== siteId || site.status !== "paused") {
			return jsonResponse(
				{ ok: false, success: false, error: "CMS site identity mismatch" },
				{ status: 409 },
			);
		}
		const receipt = await getCmsDeprovisionOperation(db, siteId);
		if (
			!receipt ||
			receipt.slug !== site.slug ||
			receipt.organizationId !== site.organizationId ||
			receipt.authoringAppId !== site.authoringAppId ||
			receipt.status !== "running"
		) {
			return jsonResponse(
				{
					ok: false,
					success: false,
					error: "CMS deprovision receipt required",
				},
				{ status: 409 },
			);
		}
		return null;
	} catch {
		return jsonResponse(
			{
				ok: false,
				success: false,
				error: "CMS deprovision authority unavailable",
			},
			{ status: 503 },
		);
	}
}
