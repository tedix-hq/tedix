/**
 * oRPC AEO (Answer Engine Optimization) Router
 *
 * Minimal, LIVE citation-rate measurement: sends realistic category queries
 * to a real LLM and grades the raw response text for an exact-text mention of
 * a target brand (and, optionally, named competitors). Mirrors the mechanism
 * Cloudflare described in "Introducing AEO measurement" (blog.cloudflare.com/
 * aeo/): probe a real model, grade the actual response text —
 * not model self-report.
 *
 * Sibling of `seo.ts`. Deliberate v1 scope cuts:
 *
 * - No persistence. This is a request/response research procedure, same
 *   shape as `seo.ts`'s `researchKeywords`/`getSerpResults` before their
 *   receipts are read back — a caller that wants a trend re-runs this and
 *   stores results itself. No new D1 table/migration for v1.
 * - The organization's Providers policy admits each probe and meters its usage.
 *
 * Auth model: org-scoped `apps:read` — same guard as `seo.ts`'s research
 * procedures. Read-only research; no app/tenant resource is mutated.
 */

import { call, implement } from "@orpc/server";
import { aeoContract } from "@tedix/api-contract/contracts/aeo";
import { isUserToken } from "@tedix/auth/jwt";
import { buildSurfaceUrl, isSurfaceSlug } from "@tedix/tenant-directory";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import {
	InvalidReadinessUrlError,
	scanAgentReadiness,
} from "../../services/aeo-agent-readiness";
import {
	DEFAULT_AEO_QUERIES,
	scoreAeoQuery,
	summarizeAeoResults,
} from "../../services/aeo-citation-scoring";
import { withOrg } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";

const aeoOs = implement(aeoContract).$context<BaseContext>();
const authedOs = aeoOs.use(withAuth);

export const scanHostname = authedOs.scanHostname
	.use(AUTHZ.appsRead)
	.use(withOrg)
	.handler(async ({ input, context, errors }) => {
		let url = input.url;
		let managedOrigin: string | undefined;
		if (input.siteId) {
			const { sitesContractRouter } = await import("./sites");
			const { sites } = await call(sitesContractRouter.list, {}, { context });
			const site = sites.find((site) => site.id === input.siteId);
			if (!site) throw createError(ErrorCodes.NOT_FOUND, "Site not found");
			if (site.activeRevisionId === null) throw errors.PRECONDITION_FAILED();
			if (site.status !== "active")
				throw createError(ErrorCodes.CONFLICT, "Site is not active.");
			url = site.url;
			const domain = platformDomain(context.env);
			const origin = URL.parse(url)?.origin;
			if (isSurfaceSlug(site.slug)) {
				const defaultOrigin =
					site.type === "docs"
						? `https://${site.slug}.docs.${domain}`
						: buildSurfaceUrl("cms", site.slug, { platformDomain: domain });
				if (origin === defaultOrigin) managedOrigin = origin;
			}
			// The CMS field is set by domain activation or platform routing.
			// A Docs canonical URL alone does not establish a routing assignment.
			if (
				site.type === "cms" &&
				site.customDomain &&
				origin === `https://${site.customDomain}`
			) {
				managedOrigin = origin;
			}
		}
		if (!url)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Choose a site or enter a URL to scan.",
			);
		try {
			return await scanAgentReadiness(url, input.profile, fetch, managedOrigin);
		} catch (error) {
			if (error instanceof InvalidReadinessUrlError) {
				throw createError(ErrorCodes.BAD_REQUEST, error.message);
			}
			console.warn("Agent readiness scan failed", safeExceptionTopology(error));
			const timedOut =
				error instanceof Error &&
				(error.name === "TimeoutError" || error.name === "AbortError");
			throw createError(
				timedOut ? ErrorCodes.SERVICE_UNAVAILABLE : ErrorCodes.BAD_GATEWAY,
				"Unable to scan the requested URL.",
			);
		}
	});

export const measureCitationRate = authedOs.measureCitationRate
	.use(AUTHZ.appsRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const { probeAeoQuery } = await import("../../services/aeo-probe");
		const queries =
			input.queries && input.queries.length > 0
				? input.queries
				: [...DEFAULT_AEO_QUERIES];
		const competitors = input.competitors ?? [];
		const runId = crypto.randomUUID();
		const userId =
			context.descopeUserId ??
			(context.user && isUserToken(context.user)
				? context.user.sub
				: undefined);

		const scores = [];
		let model: string | undefined;
		for (const query of queries) {
			const probe = await probeAeoQuery(context.env, {
				organizationId: context.organizationId,
				userId,
				runId,
				query,
				modelId: model ?? input.modelId,
			});
			if (!probe)
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"No model is available for the AEO probe under this organization's Providers policy.",
				);
			model = probe.modelRef;
			scores.push({
				...scoreAeoQuery(
					query,
					probe.responseText,
					input.targetBrand,
					competitors,
				),
				intent: probe.intent,
			});
		}

		return {
			measurementKind: "brand_mention" as const,
			targetBrand: input.targetBrand,
			model: model!,
			results: scores.map((score) => ({
				query: score.query,
				intent: score.intent,
				responseText: score.responseText,
				mentioned: score.target.mentioned,
				position: score.target.position,
				prominence: score.target.prominence,
				competitorMentions: score.competitors,
			})),
			summary: summarizeAeoResults(scores),
		};
	});

export const aeoContractRouter = aeoOs.router({
	scanHostname,
	measureCitationRate,
});
