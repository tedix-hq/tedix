import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { EmDashDBStub } from "./emdash-db";
import type { Env } from "./env";
import { getLatestSucceededCmsDeprovisionBySlug } from "@tedix/db/queries/cms-deprovision-operations";
import { readSiteDrillIdentity } from "./cms-site-drill-identity";
import { cmsQueryDb } from "./core-store";
import {
	DATABASE_RECOVER_ADMIN_PATH,
	DATABASE_RECOVERY_BOOKMARK_ADMIN_PATH,
	errorResponse,
	jsonResponse,
	verifyInternalCmsRequest,
} from "./internal-admin-http";
import type { RecoveryBundleIdentity } from "./tenant-bundles";

const CMS_CONTENT_PRESENT_SQL =
	"SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'ec_%' LIMIT 1";

/** Undo the data loss of a finished deprovision from the object's 30-day
 * history. Only an empty content database is rewound, to one minute before
 * the deprovision was requested. */
export async function databaseRecoverAdminResponse(args: {
	env: Env;
	request: Request;
	slug: string;
	url: URL;
}): Promise<Response | null> {
	const { env, request, slug, url } = args;
	if (url.pathname !== DATABASE_RECOVER_ADMIN_PATH) return null;
	if (!(await verifyInternalCmsRequest(request, env))) {
		return jsonResponse({ ok: false, error: "unauthorized" }, { status: 401 });
	}
	if (request.method !== "POST") {
		return jsonResponse(
			{ ok: false, error: "method not allowed" },
			{ status: 405, headers: { Allow: "POST" } },
		);
	}
	try {
		const receipt = await getLatestSucceededCmsDeprovisionBySlug(
			cmsQueryDb(env),
			slug,
		);
		if (!receipt)
			return jsonResponse(
				{ ok: false, error: "No finished deprovision for this CMS site" },
				{ status: 409 },
			);
		const stub = () =>
			durableObjectStubByName(env.DB_DO, env, slug) as unknown as EmDashDBStub;
		const hasContent = async () =>
			(await stub().query(CMS_CONTENT_PRESENT_SQL)).rows.length > 0;
		if (await hasContent())
			return jsonResponse(
				{ ok: false, error: "CMS content database is not empty" },
				{ status: 409 },
			);
		const restoredTo =
			Date.parse(`${receipt.createdAt.replace(" ", "T")}Z`) - 60_000;
		try {
			await stub().restoreTenantDataAt(restoredTo);
		} catch {
			// ctx.abort() disconnects the RPC; the fresh read below is the proof.
		}
		return jsonResponse({
			ok: true,
			slug,
			restoredTo: new Date(restoredTo).toISOString(),
			storageState: (await hasContent()) ? "present" : "missing",
		});
	} catch (error) {
		return errorResponse(502, "cms_storage_recover_failed", error);
	}
}

/** Capture a primary SQLite PITR bookmark for an active, exact-slug site. */
export async function databaseRecoveryBookmarkAdminResponse(args: {
	env: Env;
	request: Request;
	slug: string;
	url: URL;
	siteId: string;
	bundle: RecoveryBundleIdentity | null;
	readCurrentBundle: () => Promise<RecoveryBundleIdentity | null>;
}): Promise<Response | null> {
	const { env, request, slug, url, siteId, bundle, readCurrentBundle } = args;
	if (url.pathname !== DATABASE_RECOVERY_BOOKMARK_ADMIN_PATH) return null;
	if (!(await verifyInternalCmsRequest(request, env))) {
		return jsonResponse({ ok: false, error: "unauthorized" }, { status: 401 });
	}
	if (request.method !== "POST") {
		return jsonResponse(
			{ ok: false, error: "method not allowed" },
			{ status: 405, headers: { Allow: "POST" } },
		);
	}
	if (!bundle || bundle.slug !== slug || !siteId) {
		return jsonResponse(
			{ ok: false, error: "active CMS site and bundle required" },
			{ status: 409 },
		);
	}
	try {
		const stub = durableObjectStubByName(
			env.DB_DO,
			env,
			slug,
		) as unknown as EmDashDBStub;
		const siteDrill = await readSiteDrillIdentity(env.RECOVERY_STORAGE).catch(
			() => null,
		);
		const fixedDrillSite =
			siteDrill !== null &&
			siteId === siteDrill.siteId &&
			slug === siteDrill.slug;
		const drillProof = fixedDrillSite ? await stub.readSiteDrillProof() : null;
		const bookmark =
			drillProof?.bookmark ?? (await stub.captureRecoveryBookmark());
		if (!bookmark) {
			return jsonResponse(
				{ ok: false, error: "CMS SQLite storage missing" },
				{ status: 409 },
			);
		}
		const currentBundle = await readCurrentBundle();
		if (
			!currentBundle ||
			currentBundle.slug !== slug ||
			currentBundle.version !== bundle.version ||
			currentBundle.etag !== bundle.etag
		) {
			return jsonResponse(
				{ ok: false, error: "active CMS bundle changed during capture" },
				{ status: 409, headers: { "Cache-Control": "no-store" } },
			);
		}
		return jsonResponse(
			{
				ok: true,
				siteId,
				slug,
				bundle: { version: bundle.version, etag: bundle.etag },
				bookmark,
				...(drillProof
					? {
							databaseDigest: drillProof.databaseDigest,
							schedulerHeartbeatValue: drillProof.schedulerHeartbeatValue,
							schedulerHeartbeatRevision: drillProof.schedulerHeartbeatRevision,
						}
					: {}),
				capturedAt: new Date().toISOString(),
			},
			{ headers: { "Cache-Control": "no-store" } },
		);
	} catch {
		return jsonResponse(
			{ ok: false, error: "CMS recovery bookmark unavailable" },
			{ status: 502 },
		);
	}
}
