import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { EmDashDBStub } from "./emdash-db";
import type { Env } from "./env";
import { cmsDeprovisionDeleteGuard } from "./cms-deprovision-delete-guard";
import {
	DATABASE_DEPROVISION_ADMIN_PATH,
	jsonResponse,
	verifyInternalCmsRequest,
} from "./internal-admin-http";

export async function databaseDeprovisionAdminResponse(args: {
	env: Env;
	request: Request;
	slug: string;
	url: URL;
}): Promise<Response | null> {
	const { env, request, slug, url } = args;
	if (url.pathname !== DATABASE_DEPROVISION_ADMIN_PATH) return null;
	if (!(await verifyInternalCmsRequest(request, env))) {
		return jsonResponse({ ok: false, error: "unauthorized" }, { status: 401 });
	}
	if (request.method !== "DELETE") {
		return jsonResponse(
			{ ok: false, error: "method not allowed" },
			{ status: 405, headers: { Allow: "DELETE" } },
		);
	}
	const denied = await cmsDeprovisionDeleteGuard(env, request, slug);
	if (denied) return denied;
	const stub = durableObjectStubByName(
		env.DB_DO,
		env,
		slug,
	) as unknown as EmDashDBStub;
	await stub.deleteTenantData();
	return jsonResponse({
		ok: true,
		slug,
		deletedStorage: true,
	});
}
