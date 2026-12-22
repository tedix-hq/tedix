import type { Env } from "./env";
import {
	DATABASE_RUNTIME_ADMIN_PATH,
	verifyInternalCmsRequest,
	jsonResponse,
} from "./internal-admin-http";
import {
	type BundleDatabaseAdapterReport,
	detectBundleDatabaseAdapter,
	loadBundleModules,
	lookupActiveBundle,
} from "./tenant-bundles";

type ActiveBundleRuntimeReport = BundleDatabaseAdapterReport & {
	mainModule: string;
	moduleCount: number;
};

export interface DatabaseRuntimeAdminDependencies {
	lookupActiveBundle: typeof lookupActiveBundle;
	loadBundleModules: typeof loadBundleModules;
}

const DATABASE_RUNTIME_ADMIN_DEPENDENCIES: DatabaseRuntimeAdminDependencies = {
	lookupActiveBundle,
	loadBundleModules,
};

export async function databaseRuntimeAdminResponse(
	args: {
		env: Env;
		request: Request;
		slug: string;
		url: URL;
	},
	dependencies: DatabaseRuntimeAdminDependencies = DATABASE_RUNTIME_ADMIN_DEPENDENCIES,
): Promise<Response | null> {
	const { env, request, slug, url } = args;
	if (url.pathname !== DATABASE_RUNTIME_ADMIN_PATH) return null;

	if (!(await verifyInternalCmsRequest(request, env))) {
		return jsonResponse(
			{
				ok: false,
				error: env.CMS_INTERNAL_AUTH_TOKEN
					? "unauthorized"
					: "cms-runtime missing CMS_INTERNAL_AUTH_TOKEN",
			},
			{ status: 401 },
		);
	}

	if (!["GET", "HEAD"].includes(request.method)) {
		return jsonResponse(
			{ ok: false, error: "method not allowed" },
			{ status: 405, headers: { Allow: "GET, HEAD" } },
		);
	}

	const bundle = await dependencies.lookupActiveBundle(env, slug);
	let activeBundleReport: ActiveBundleRuntimeReport | null = null;
	if (bundle) {
		const { mainModule, modules } = await dependencies.loadBundleModules(
			env,
			bundle.r2Prefix,
		);
		activeBundleReport = {
			...detectBundleDatabaseAdapter(modules),
			mainModule,
			moduleCount: Object.keys(modules).length,
		};
	}

	return jsonResponse({
		ok: true,
		slug,
		databaseRuntime: {
			currentBackend: "durableObjects",
			durableObjectName: slug,
		},
		activeBundle: bundle
			? {
					version: bundle.version,
					r2Prefix: bundle.r2Prefix,
					etag: bundle.etag,
					mainModule: activeBundleReport?.mainModule ?? bundle.mainModule,
					moduleCount: activeBundleReport?.moduleCount ?? null,
					databaseAdapter: activeBundleReport?.adapter ?? "unknown",
					databaseAdapterEvidence: activeBundleReport?.evidence ?? [],
				}
			: null,
	});
}
