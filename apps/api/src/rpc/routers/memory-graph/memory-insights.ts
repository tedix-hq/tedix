import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError, skipOutputValidation } from "../../orpc";
import { assembleContext } from "../../../services/memory-graph-context-assembly";
import { getExpertise } from "@tedix/db/queries/memory-graph/expertise";
import { getMemoryGraphStats } from "@tedix/db/queries/memory-graph/stats";
import {
	getDomainByName,
	listDomains,
} from "@tedix/db/queries/memory-graph/domains";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { withOrg } from "../../org-scope";
import { privateMemoryTedi } from "./memory-search-scope";
import { authed } from "./policy-operations";

const listDomainsProcedure = authed.listDomains
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ context }) => {
		const orgId = context.organizationId;
		const domains = await listDomains(context.db, { organizationId: orgId });
		return {
			domains,
		};
	});

export const listDomainsRoute = skipOutputValidation(listDomainsProcedure);

const statsProcedure = authed.stats
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ context }) => {
		const orgId = context.organizationId;
		return getMemoryGraphStats(context.db, { organizationId: orgId });
	});

export const stats = skipOutputValidation(statsProcedure);

// NOTE: The Home kernel does NOT call this handler on the per-turn path.
// It uses the bounded relevance blend in kernel/context-assembly.ts
// (assembleHomeContext: one org-scoped D1 search, fail-soft,
// ahead of the static getTopPlatformFacts top-N). Explicit graph assembly
// rechecks the D1-owned projection and GDS freshness on every request; when
// admission fails it degrades to D1 without graph-derived boosts.

const assembleProcedure = authed.assemble
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		return assembleContext(context.db, {
			query: input.query,
			orgId,
			tediId: await privateMemoryTedi(context, orgId, input.tediId),
			maxTokens: input.maxTokens,
			domains: input.domains,
			factTypes: input.factTypes,
		});
	});

export const assemble = skipOutputValidation(assembleProcedure);

const expertiseProcedure = authed.expertise
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		let tediId = input.tediId ?? context.tediId;

		// Auto-resolve: if no tediId from input or context, find the org's first tedi
		if (!tediId) {
			const { getTedisByOrganization } =
				await import("@tedix/db/queries/tedi-roster");
			const orgTedis = await getTedisByOrganization(context.db, orgId);
			if (orgTedis.length > 0) {
				tediId = orgTedis[0]!.id;
			}
		}
		if (!tediId)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"tediId is required — provide it explicitly or authenticate as a tedi",
			);
		// The query scopes domains. Resolve an explicit tedi inside the caller's
		// organization so another organization's tedi looks the same as a missing one.
		if (input.tediId) {
			const tedi = await getTediByIdForOrganization(
				context.db,
				input.tediId,
				orgId,
			);
			if (!tedi) throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
		}
		// A read must not create domains: an unknown domain has no expertise.
		let domainId: string | undefined;
		if (input.domain) {
			const d = await getDomainByName(
				context.db,
				{ organizationId: orgId },
				input.domain,
			);
			if (!d) return { expertise: [] };
			domainId = d.id;
		}
		const results = await getExpertise(
			context.db,
			{ organizationId: orgId },
			tediId,
			domainId,
		);
		return {
			expertise: results,
		};
	});

export const expertise = skipOutputValidation(expertiseProcedure);
