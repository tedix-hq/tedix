/**
 * Fleet-scoped legacy-census relay.
 *
 * apps/api can reach apps/tedi-runtime only through this edge. This route
 * forwards one page of AgentTediDO object ids to the runtime's
 * `/__internal/legacy-census` and returns its aggregate counts unchanged. The
 * runtime reads each object's storage without starting it; see
 * apps/tedi-runtime/src/legacy-census.ts.
 *
 * Mounted before tedi resolution: a page of object ids is not one tedi.
 */

import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import { Hono } from "hono";
import type { AppEnv } from "../types";

export const LEGACY_CENSUS_PATH = "/__internal/legacy-census";

/** One page wakes at most 100 objects at bounded concurrency on the runtime. */
const RUNTIME_TIMEOUT_MS = 120_000;

const legacyCensus = new Hono<AppEnv>();

// authz: service binding only. The caller is apps/api on behalf of a platform
// admin; the answer is aggregate counts with no tenant data.
legacyCensus.post(LEGACY_CENSUS_PATH, async (c) => {
	if (!isServiceBinding(c.req.raw.headers)) {
		return c.json({ error: "Not found" }, 404);
	}
	const runtime = c.env.TEDI_RUNTIME_SERVICE;
	if (!runtime) return c.json({ error: "runtime_unbound" }, 503);
	const response = await runtime.fetch(
		`http://tedi-runtime${LEGACY_CENSUS_PATH}`,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Service-Binding": "true",
			},
			body: await c.req.raw.text(),
			signal: AbortSignal.timeout(RUNTIME_TIMEOUT_MS),
		},
	);
	return new Response(response.body, {
		status: response.status,
		headers: { "Content-Type": "application/json" },
	});
});

export { legacyCensus };
