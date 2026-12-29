import { organizationMemoryWriter } from "../../../services/organization-memory-binding";
import { resolveFactReader } from "../../../services/decision-reader";
import { AUTHZ } from "../../orpc-authorization";
import { createEdge } from "@tedix/db/queries/memory-graph/edges";
import {
	isUnapprovedRule,
	withoutRuleDrafts,
} from "@tedix/db/schema/memory-fact-policy";
import type { MemoryFact, NewMemoryFact } from "@tedix/db/schema/memory-facts";
import { getFactById } from "@tedix/db/queries/memory-graph/facts";
import { getGapStats, listGaps } from "@tedix/db/queries/memory-graph/gaps";
import { searchFacts } from "@tedix/db/queries/memory-graph/fact-search";
import { getMemoryHealthExtended } from "@tedix/db/queries/memory-graph/health";
import { getMemoryHealthFindings } from "@tedix/db/queries/memory-graph/health-findings";
import { getGraphClient } from "../../../integrations/graph-db/client";
import {
	getDomainByName,
	getOrCreateDomain,
	listDomains,
} from "@tedix/db/queries/memory-graph/domains";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { withOrg } from "../../org-scope";
import { authed } from "./policy-operations";

function createGapFact(
	context: BaseContext,
	params: Pick<
		NewMemoryFact,
		"organizationId" | "domainId" | "content" | "metadata"
	> & { tediId?: string },
): Promise<MemoryFact> {
	return organizationMemoryWriter(context, "memory_graph_gaps_detect").create({
		...params,
		id: crypto.randomUUID(),
		tediId: params.tediId ?? null,
		factType: "gap",
		confidence: 0.8,
		visibility: params.tediId ? "private" : "org",
		accessCount: 0,
	});
}

export // =============================================================================
// GAPS
// =============================================================================

const gapsDetect = authed.gaps.detect
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const domain = await getOrCreateDomain(
			context.db,
			{ organizationId: orgId },
			input.domain,
		);

		// Get all facts in the domain
		const facts = await searchFacts(context.db, {
			organizationId: orgId,
			domainId: domain.id,
			includeArchived: false,
		});

		// Get sub-domains (children of this domain)
		const allDomains = await listDomains(context.db, {
			organizationId: context.organizationId,
		});
		const subDomains = allDomains.filter((d) => d.parentId === domain.id);
		const gapsFound = [];

		// Check for sub-domains with zero coverage
		for (const sub of subDomains) {
			const subFacts = facts.filter((f) => f.domainId === sub.id);
			if (subFacts.length === 0) {
				const gap = await createGapFact(context, {
					organizationId: orgId,
					tediId: input.tediId,
					domainId: domain.id,
					content: `No knowledge about sub-topic "${sub.name}" in domain "${input.domain}"`,
					metadata: {
						detectedBy: "self_test",
						severity: "moderate",
						adjacentDomains: [],
						attempts: 0,
					},
				});
				gapsFound.push(gap);
			}
		}

		// Check for low-confidence areas
		const lowConfFacts = facts.filter((f) => f.confidence < 0.5);
		if (lowConfFacts.length > 3) {
			const gap = await createGapFact(context, {
				organizationId: orgId,
				tediId: input.tediId,
				domainId: domain.id,
				content: `${lowConfFacts.length} facts in "${input.domain}" have low confidence (<0.5) — weak area needing verification`,
				metadata: {
					detectedBy: "self_test",
					severity: lowConfFacts.length > 10 ? "critical" : "moderate",
					adjacentDomains: [],
					attempts: 0,
				},
			});
			gapsFound.push(gap);
		}

		// Check for stale facts (>90 days old without access)
		const ninetyDaysAgo = new Date(
			Date.now() - 90 * 24 * 60 * 60 * 1000,
		).toISOString();
		const staleFacts = facts.filter((f) => {
			const lastTouch =
				f.lastAccessedAt ?? f.lastVerifiedAt ?? f.createdAt ?? "";
			return lastTouch < ninetyDaysAgo;
		});
		if (staleFacts.length > 5) {
			const gap = await createGapFact(context, {
				organizationId: orgId,
				tediId: input.tediId,
				domainId: domain.id,
				content: `${staleFacts.length} stale facts in "${input.domain}" (>90 days without access) — knowledge may be outdated`,
				metadata: {
					detectedBy: "self_test",
					severity: "minor",
					adjacentDomains: [],
					attempts: 0,
				},
			});
			gapsFound.push(gap);
		}
		return {
			gapsFound,
			domain: input.domain,
		};
	});

export const gapsList = authed.gaps.list
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		let domainId: string | undefined;
		if (input.domain) {
			const d = await getDomainByName(
				context.db,
				{ organizationId: orgId },
				input.domain,
			);
			if (!d) return { gaps: [] };
			domainId = d.id;
		}
		const gaps = await listGaps(
			context.db,
			{ organizationId: orgId },
			{
				domainId,
				severity: input.severity,
				tediId: input.tediId,
				callerTediId: context.tediId,
				limit: input.limit,
			},
		);
		return {
			gaps: gaps.map(withoutRuleDrafts),
		};
	});

export const gapsResolve = authed.gaps.resolve
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const scope = { organizationId: context.organizationId };
		const reader = await resolveFactReader(context);
		const gap = await getFactById(context.db, scope, input.gapId, reader);
		if (
			!gap ||
			gap.organizationId !== scope.organizationId ||
			gap.factType !== "gap"
		) {
			throw createError(ErrorCodes.NOT_FOUND, `Gap not found: ${input.gapId}`);
		}
		const resolvedBy = await getFactById(
			context.db,
			scope,
			input.resolvedByFactId,
			reader,
		);
		if (!resolvedBy || resolvedBy.organizationId !== scope.organizationId) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				`Resolving fact not found: ${input.resolvedByFactId}`,
			);
		}
		if (isUnapprovedRule(resolvedBy))
			throw createError(
				ErrorCodes.CONFLICT,
				"A rule waiting for approval cannot resolve a gap",
			);
		const now = new Date().toISOString();
		await organizationMemoryWriter(context, "memory_graph_gaps_resolve").update(
			gap,
			{
				metadata: {
					...gap.metadata,
					resolvedBy: input.resolvedByFactId,
					resolvedAt: now,
				},
				archivedAt: now,
			},
			"archive",
		);
		await createEdge(context.db, scope, {
			id: crypto.randomUUID(),
			sourceFactId: input.resolvedByFactId,
			targetFactId: input.gapId,
			relationType: "supersedes",
			strength: 0.9,
			context: "Resolves knowledge gap",
		});
		return {
			success: true,
		};
	});

export const gapsReport = authed.gaps.report
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ context }) => {
		const orgId = context.organizationId;
		return getGapStats(context.db, { organizationId: orgId });
	});

// =============================================================================
// HEALTH (Extended)
// =============================================================================

export // =============================================================================
// HEALTH (Extended)
// =============================================================================

const health = authed.health
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ context }) => {
		const orgId = context.organizationId;
		return getMemoryHealthExtended(context.db, { organizationId: orgId });
	});

export const healthFindings = authed.healthFindings
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ context }) => {
		const orgId = context.organizationId;
		const result = await getMemoryHealthFindings(
			context.db,
			{ organizationId: orgId },
			await resolveFactReader(context),
		);
		// Configuration only: no Neo4j probe. D1 stays canonical either way.
		return {
			...result,
			graphLayer: { configured: getGraphClient(context.env) !== null },
		};
	});

// =============================================================================
// LINK
// =============================================================================
