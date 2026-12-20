import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import { base, createError, ErrorCodes } from "./orpc";

/**
 * Service binding authentication (Worker-to-Worker only).
 *
 * Used for internal endpoints that should NOT be publicly accessible:
 * - syncFromDescope (MCP service calls via binding)
 * - analytics tracking (MCP internal calls via binding)
 *
 * No token fallback — service binding is the only accepted path.
 * Callers must use wrangler service bindings (API_SERVICE) to reach these endpoints.
 */
export const withServiceAuth = base.middleware(async ({ context, next }) => {
	if (isServiceBinding(context.headers)) {
		context.authType = "service-binding";
		return next({ context });
	}

	// No token fallback — service binding is the only accepted path
	throw createError(
		ErrorCodes.UNAUTHORIZED,
		"Service binding required. Direct HTTP with service tokens is no longer supported. Ensure API_SERVICE binding is configured in wrangler.jsonc.",
	);
});
