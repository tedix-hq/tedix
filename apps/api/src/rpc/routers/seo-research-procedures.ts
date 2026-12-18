import { baseErrorConstructors } from "@tedix/api-contract/errors";
import {
	getBacklinksOverview as fetchBacklinksOverview,
	getDomainOverview as fetchDomainOverview,
	researchKeywords as fetchKeywordResearch,
	getSerpResults as fetchSerpResults,
} from "../../integrations/dataforseo/research";
import { requireAppForOrg } from "../app-scope";
import { withOrg } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { createError, ErrorCodes } from "../orpc";
import {
	mapDataForSeoError,
	providerReceipt,
	runSeoResearch,
} from "./dataforseo";
import { authedOs } from "./seo-procedure-builder";

function normalizeDomain(value: string): string {
	try {
		const url = new URL(
			value.includes("://") ? value : `https://${value.trim()}`,
		);
		const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
		// HTTP(S) URL parsing canonicalizes IPv4 and brackets IPv6 literals.
		if (
			(url.protocol !== "http:" && url.protocol !== "https:") ||
			url.username ||
			url.password ||
			!/^[^.]+(?:\.[^.]+)+$/.test(hostname) ||
			/^\d+(?:\.\d+){3}$/.test(hostname) ||
			hostname.startsWith("[")
		)
			throw baseErrorConstructors.BAD_REQUEST({ message: "" });
		return hostname;
	} catch {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Expected a valid domain such as example.com",
		);
	}
}

function normalizeBacklinksTarget(value: string): string {
	const trimmed = value.trim();
	if (!trimmed.includes("://")) return normalizeDomain(trimmed);
	try {
		const url = new URL(trimmed);
		if (!["http:", "https:"].includes(url.protocol))
			throw baseErrorConstructors.BAD_REQUEST({ message: "" });
		url.hash = "";
		return url.toString();
	} catch {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Expected a valid domain or HTTP(S) page URL",
		);
	}
}

export const researchKeywords = authedOs.researchKeywords
	.use(AUTHZ.appsRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		await requireAppForOrg(context.db, orgId, input.appId);
		try {
			const { result, billing } = await runSeoResearch(
				context,
				orgId,
				input.appId,
				"research_keywords",
				(client) => fetchKeywordResearch(client, input),
			);
			return {
				keyword: input.keyword,
				locationCode: input.locationCode,
				languageCode: input.languageCode,
				items: result.data,
				receipt: providerReceipt(result.receipt, billing),
			};
		} catch (error) {
			return mapDataForSeoError(error);
		}
	});

export const getSerpResults = authedOs.getSerpResults
	.use(AUTHZ.appsRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		await requireAppForOrg(context.db, orgId, input.appId);
		try {
			const { result, billing } = await runSeoResearch(
				context,
				orgId,
				input.appId,
				"get_serp_results",
				(client) => fetchSerpResults(client, input),
			);
			return {
				keyword: input.keyword,
				locationCode: input.locationCode,
				languageCode: input.languageCode,
				device: input.device,
				items: result.data,
				receipt: providerReceipt(result.receipt, billing),
			};
		} catch (error) {
			return mapDataForSeoError(error);
		}
	});

export const getDomainOverview = authedOs.getDomainOverview
	.use(AUTHZ.appsRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		await requireAppForOrg(context.db, orgId, input.appId);
		const domain = normalizeDomain(input.domain);
		try {
			const { result, billing } = await runSeoResearch(
				context,
				orgId,
				input.appId,
				"get_domain_overview",
				(client) =>
					fetchDomainOverview(client, {
						...input,
						domain,
					}),
			);
			return {
				domain,
				locationCode: input.locationCode,
				languageCode: input.languageCode,
				organicTraffic: result.data.organicTraffic,
				organicKeywords: result.data.organicKeywords,
				receipt: providerReceipt(result.receipt, billing),
			};
		} catch (error) {
			return mapDataForSeoError(error);
		}
	});

export const getBacklinksOverview = authedOs.getBacklinksOverview
	.use(AUTHZ.appsRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		await requireAppForOrg(context.db, orgId, input.appId);
		const target = normalizeBacklinksTarget(input.target);
		try {
			const { result, billing } = await runSeoResearch(
				context,
				orgId,
				input.appId,
				"get_backlinks_overview",
				(client) =>
					fetchBacklinksOverview(client, {
						target,
						includeSubdomains: input.includeSubdomains,
					}),
			);
			return {
				...result.data,
				receipt: providerReceipt(result.receipt, billing),
			};
		} catch (error) {
			return mapDataForSeoError(error);
		}
	});
