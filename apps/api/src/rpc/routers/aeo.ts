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
import { validateUrl } from "@tedix/ssrf-guard";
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

async function routedDocsOrigin(
	url: string,
	siteId: string,
	domain: string,
): Promise<string | undefined> {
	const target = URL.parse(url);
	if (
		!target ||
		target.port ||
		target.username ||
		target.password ||
		!validateUrl(url) ||
		validateUrl(url, { allowTedixHosts: true })
	) {
		return;
	}
	const routeCheck = new URL(
		`https://docs.${domain}/.well-known/tedix-docs-route`,
	);
	routeCheck.searchParams.set("hostname", target.hostname);
	routeCheck.searchParams.set("siteId", siteId);
	const response = await fetch(routeCheck.toString(), {
		method: "HEAD",
		redirect: "manual",
		signal: AbortSignal.timeout(5_000),
	});
	if (response.status === 204) return target.origin;
	if (response.status !== 404) throw new Error("Docs route lookup failed");
}

export const scanHostname = authedOs.scanHostname
	.use(AUTHZ.appsRead)
	.use(withOrg)
	.handler(async ({ input, context, errors }) => {
		let url = input.url;
		let managedOrigin: string | undefined;
		let publicDocsSiteId: string | undefined;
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
			if (site.type === "docs") {
				if (site.accessMode === "public") publicDocsSiteId = site.id;
			} else {
				const defaultOrigin = isSurfaceSlug(site.slug)
					? buildSurfaceUrl("cms", site.slug, { platformDomain: domain })
					: null;
				const customOrigin = site.customDomain
					? `https://${site.customDomain}`
					: null;
				if (origin === defaultOrigin || origin === customOrigin)
					managedOrigin = origin;
			}
		}
		if (!url)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Choose a site or enter a URL to scan.",
			);
		try {
			if (publicDocsSiteId)
				managedOrigin = await routedDocsOrigin(
					url,
					publicDocsSiteId,
					platformDomain(context.env),
				);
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
