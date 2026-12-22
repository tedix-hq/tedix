import {
	enterCmsProvisioningPermit,
	enterCmsRestorePermit,
	leaveCmsRestorePermit,
} from "@tedix/db/queries/cms-restore-fences/permits";
import { getCmsSiteBySlug } from "@tedix/db/queries/cms-sites/records";
import {
	CmsMediaBucketCreateOutcomeUnknownError,
	deleteCmsMediaBucket,
	inspectCmsMediaBucket,
	provisionCmsMediaBucket,
} from "@tedix/provisioning/cms-tenant-resources";
import { cmsDeprovisionDeleteGuard } from "./cms-deprovision-delete-guard";
import { cmsQueryDb } from "./core-store";
import type { Env } from "./env";
import {
	CMS_SITE_ID_HEADER,
	MEDIA_BUCKET_ADMIN_PATH,
	MEDIA_BUCKET_INTENT_HEADER,
	errorResponse,
	jsonResponse,
	verifyInternalCmsRequest,
} from "./internal-admin-http";
import { cmsRestoreFenceResponse } from "./tenant-restore-fence";
import { CmsRestoreFenceUnavailableError } from "./tenant-restore-permit-queries";

/** An uncertain provider create keeps its exact-site claim for reconciliation. */
async function withCmsMediaBucketPermit<T>(
	db: ReturnType<typeof cmsQueryDb>,
	identity: { siteId: string; slug: string; restoreEpoch: number },
	enter: typeof enterCmsRestorePermit,
	run: () => Promise<T>,
): Promise<{ admitted: false } | { admitted: true; value: T }> {
	const permit = {
		...identity,
		permitId: `admin:media-bucket:${crypto.randomUUID()}`,
		kind: "nested" as const,
	};
	let admitted: boolean;
	try {
		admitted = await enter(db, permit);
	} catch {
		throw new CmsRestoreFenceUnavailableError();
	}
	if (!admitted) return { admitted: false };
	let unknownOutcome = false;
	try {
		return { admitted: true, value: await run() };
	} catch (error) {
		unknownOutcome = error instanceof CmsMediaBucketCreateOutcomeUnknownError;
		throw error;
	} finally {
		if (!unknownOutcome) {
			try {
				if (!(await leaveCmsRestorePermit(db, permit)))
					throw new CmsRestoreFenceUnavailableError();
			} catch {
				throw new CmsRestoreFenceUnavailableError();
			}
		}
	}
}

export async function mediaBucketAdminResponse(args: {
	accountId: string;
	env: Env;
	r2Token: string;
	request: Request;
	slug: string;
	url: URL;
}): Promise<Response | null> {
	const { accountId, env, r2Token, request, slug, url } = args;
	if (url.pathname !== MEDIA_BUCKET_ADMIN_PATH) return null;
	const mediaBucketConfig = {
		accountId,
		apiToken: r2Token,
		r2Jurisdiction: env.CF_R2_JURISDICTION || undefined,
	};
	if (!(await verifyInternalCmsRequest(request, env))) {
		return jsonResponse(
			{ success: false, error: "unauthorized" },
			{ status: 401 },
		);
	}
	if (!["GET", "POST", "DELETE"].includes(request.method)) {
		return jsonResponse(
			{ success: false, error: "method not allowed" },
			{ status: 405, headers: { Allow: "GET, POST, DELETE" } },
		);
	}
	if (request.method === "POST") {
		const intent = request.headers.get(MEDIA_BUCKET_INTENT_HEADER);
		if (intent !== "create" && intent !== "repair") {
			return jsonResponse(
				{ success: false, error: "CMS media intent required" },
				{ status: 400 },
			);
		}
		const siteId = request.headers.get(CMS_SITE_ID_HEADER);
		if (
			!siteId ||
			!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
				siteId,
			)
		) {
			return jsonResponse(
				{ success: false, error: "CMS site ID required" },
				{ status: 400 },
			);
		}
		let site: Awaited<ReturnType<typeof getCmsSiteBySlug>>;
		let db: ReturnType<typeof cmsQueryDb>;
		try {
			db = cmsQueryDb(env);
			site = await getCmsSiteBySlug(db, slug);
		} catch {
			return cmsRestoreFenceResponse();
		}
		if (!site || site.id !== siteId) {
			return jsonResponse(
				{ success: false, error: "CMS site identity mismatch" },
				{ status: 409 },
			);
		}
		if (intent === "repair" && site.status !== "active") {
			return jsonResponse(
				{ success: false, error: "active CMS site required" },
				{ status: 409 },
			);
		}
		try {
			const config = mediaBucketConfig;
			const permitted = await withCmsMediaBucketPermit(
				db,
				{ siteId, slug, restoreEpoch: site.restoreEpoch },
				intent === "create"
					? enterCmsProvisioningPermit
					: enterCmsRestorePermit,
				() => provisionCmsMediaBucket(config, slug),
			);
			if (!permitted.admitted) return cmsRestoreFenceResponse();
			return jsonResponse({ success: true, ...permitted.value });
		} catch (error) {
			if (error instanceof CmsRestoreFenceUnavailableError)
				return cmsRestoreFenceResponse();
			return errorResponse(502, "cms_media_bucket_provision_failed", error);
		}
	}
	try {
		const config = mediaBucketConfig;
		if (request.method === "DELETE") {
			const denied = await cmsDeprovisionDeleteGuard(env, request, slug);
			if (denied) return denied;
			const deleted = await deleteCmsMediaBucket(config, slug);
			return jsonResponse({ success: true, deleted });
		}
		const result = await inspectCmsMediaBucket(config, slug);
		return jsonResponse({ success: true, ...result });
	} catch (error) {
		return errorResponse(502, "cms_media_bucket_request_failed", error);
	}
}
