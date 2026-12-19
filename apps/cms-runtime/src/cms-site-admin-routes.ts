import type { Env } from "./env";
import { lookupOrg } from "./cms-org-info";
import { databaseDeprovisionAdminResponse } from "./database-deprovision-admin";
import {
	databaseContentRowsAdminResponse,
	databaseSchemaDiagnosticResponse,
	databaseStorageAdminResponse,
} from "./database-inspection-admin";
import {
	databaseRecoverAdminResponse,
	databaseRecoveryBookmarkAdminResponse,
} from "./database-recovery-admin";
import {
	DATABASE_RECOVERY_BOOKMARK_ADMIN_PATH,
	jsonResponse,
	verifyInternalCmsRequest,
} from "./internal-admin-http";
import { mediaBucketAdminResponse } from "./media-bucket-admin";
import { lookupUniqueRecoveryBundle } from "./tenant-bundles";
import {
	cmsRecoveryAdminResponse,
	cmsSiteRestoreAdminResponse,
} from "./recovery-admin";

// Deprovision pauses the site before invoking these service-only routes.
// They must remain reachable even when public tenant routing is disabled.
export async function cmsServiceAdminResponse(options: {
	env: Env;
	request: Request;
	slug: string;
	url: URL;
	accountId: string;
	r2Token: string;
}): Promise<Response | null> {
	const { env, request, slug, url, accountId, r2Token } = options;
	const databaseDeprovision = await databaseDeprovisionAdminResponse({
		env,
		request,
		slug,
		url,
	});
	if (databaseDeprovision) return databaseDeprovision;

	const databaseContentRows = await databaseContentRowsAdminResponse({
		env,
		request,
		slug,
		url,
	});
	if (databaseContentRows) return databaseContentRows;

	const databaseRecover = await databaseRecoverAdminResponse({
		env,
		request,
		slug,
		url,
	});
	if (databaseRecover) return databaseRecover;

	const databaseStorage = await databaseStorageAdminResponse({
		env,
		request,
		slug,
		url,
	});
	if (databaseStorage) return databaseStorage;
	const schemaDiagnostic = await databaseSchemaDiagnosticResponse({
		env,
		request,
		slug,
		url,
	});
	if (schemaDiagnostic) return schemaDiagnostic;

	const mediaBucketAdmin = await mediaBucketAdminResponse({
		accountId,
		env,
		r2Token,
		request,
		slug,
		url,
	});
	if (mediaBucketAdmin) return mediaBucketAdmin;

	if (url.pathname === DATABASE_RECOVERY_BOOKMARK_ADMIN_PATH) {
		if (!(await verifyInternalCmsRequest(request, env))) {
			return jsonResponse(
				{ ok: false, error: "unauthorized" },
				{ status: 401 },
			);
		}
		const activeSite = await lookupOrg(env, slug, true);
		if (!activeSite) {
			return jsonResponse(
				{ ok: false, error: "active CMS site required" },
				{ status: 404 },
			);
		}
		const bundle = await lookupUniqueRecoveryBundle(env, slug);
		return (await databaseRecoveryBookmarkAdminResponse({
			env,
			request,
			slug,
			url,
			siteId: activeSite.siteId,
			bundle,
			readCurrentBundle: () => lookupUniqueRecoveryBundle(env, slug),
		}))!;
	}
	const recoveryAdmin = await cmsRecoveryAdminResponse({
		env,
		request,
		slug,
		url,
	});
	if (recoveryAdmin) return recoveryAdmin;
	const siteRestoreAdmin = await cmsSiteRestoreAdminResponse({
		env,
		request,
		slug,
		url,
	});
	if (siteRestoreAdmin) return siteRestoreAdmin;
	return null;
}
