import { isServiceBinding, secureEqual } from "@tedix/worker-kit/request-auth";

/**
 * Refuses a fleet-scoped store request without both proofs. Unlike the
 * per-tedi admin routes, a binding marker alone does not reach another
 * tenant's store.
 */
export async function refuseFleetOperatorRequest(
	request: Request,
	env: Cloudflare.Env,
): Promise<Response | null> {
	if (
		!isServiceBinding(request.headers) ||
		!(await secureEqual(
			request.headers.get("X-Tedix-Admin-Token"),
			(env as { SECRETS_MASTER_KEY?: string }).SECRETS_MASTER_KEY,
		))
	)
		return new Response("Forbidden", { status: 403 });
	return request.method === "POST"
		? null
		: new Response("Method Not Allowed", { status: 405 });
}
