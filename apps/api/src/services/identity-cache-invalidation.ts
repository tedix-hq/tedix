import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { coreDb } from "@tedix/db/core-store/scope";
import { invalidateAuthContextCache } from "@tedix/db/queries/auth-context-cache";

/** Only the named internal service entrypoint exposes this logout fence. */
export async function invalidateIdentityCache(
	request: Request,
	env: CoreStoreEnv,
) {
	if (request.method !== "POST") return new Response(null, { status: 405 });
	const db = coreDb(env);
	await invalidateAuthContextCache(db);
	return new Response(null, { status: 204 });
}
