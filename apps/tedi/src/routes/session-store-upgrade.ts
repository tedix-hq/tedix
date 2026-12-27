/**
 * Hands operator calls on one or all agent stores to apps/tedi-runtime.
 *
 * Mounted before tedi resolution: they must reach paused and inactive
 * tedis, which hostname resolution answers with 404. The runtime also requires
 * the admin token.
 */

import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import { Hono } from "hono";
import type { AppEnv } from "../types";

const sessionStoreUpgrade = new Hono<AppEnv>();

// authz: service binding only; public ingress has the marker stripped.
const PATHS = [
	"/__internal/session-store/upgrade",
	"/__internal/session-store/census",
	"/__internal/session-store/workspace-census",
	"/__internal/withhold-billing-figures",
	"/__internal/billing-read-counts",
];
sessionStoreUpgrade.on("POST", PATHS, async (c) => {
	if (!isServiceBinding(c.req.raw.headers)) {
		return c.json({ ok: false, error: "Service binding required" }, 401);
	}
	if (!c.env.TEDI_RUNTIME_SERVICE) {
		return c.json({ ok: false, error: "Agent runtime is not bound" }, 503);
	}
	return c.env.TEDI_RUNTIME_SERVICE.fetch(c.req.raw);
});

export { sessionStoreUpgrade };
