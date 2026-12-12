/**
 * `controlPlane.listPlatformCronHealth` returns TEDIX's own infrastructure:
 * every platform cron id, its cadence and freshness SLO, the raw error string
 * of its last failed fire, and a deep link into the Tedix Cloudflare account.
 * `platform_cron_executions` carries no org column, so the handler cannot scope
 * the result by tenant — the guard IS the boundary.
 *
 * It shipped on `AUTHZ.analyticsRead` (an ordinary tenant permission) behind a
 * bare `requireOrgId`, which asserts the caller HAS an org and scopes nothing.
 * Every tenant's Automation page therefore rendered our fleet. Reference
 * identity on the middleware chain is what freezes the correction: a future
 * edit that swaps the guard back to any tenant-reachable plane fails here.
 */

import { Procedure, unlazy } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import { AUTHZ } from "../orpc-authorization";
import { apiRouter } from "./index";

describe("platform cron health authority", () => {
	it("is guarded by platform authority, not a tenant permission", async () => {
		const { default: controlPlane } = await unlazy(apiRouter.controlPlane);
		const procedure = controlPlane.listPlatformCronHealth;
		expect(procedure).toBeInstanceOf(Procedure);
		const middlewares = procedure["~orpc"].orderedMiddlewares.map(
			(entry) => entry.middleware,
		);

		expect(middlewares).toContain(AUTHZ.platformAdmin);
		expect(middlewares).not.toContain(AUTHZ.analyticsRead);
	}, 120_000);

	// The single-row retention trace deletes core rows in any organization.
	it("guards the retention row trace by platform authority", async () => {
		const { default: controlPlane } = await unlazy(apiRouter.controlPlane);
		const procedure = controlPlane.traceRetentionRow;
		expect(procedure).toBeInstanceOf(Procedure);
		expect(
			procedure["~orpc"].orderedMiddlewares.map((entry) => entry.middleware),
		).toContain(AUTHZ.platformAdmin);
	}, 120_000);
});
