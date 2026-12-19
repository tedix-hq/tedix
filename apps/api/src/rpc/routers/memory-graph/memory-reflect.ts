import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import {
	createEdge,
	getEdgesForFacts,
} from "@tedix/db/queries/memory-graph/edges";
import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import {
	archiveLowConfidence,
	decayConfidence,
	resetCollapsedConfidence,
} from "@tedix/db/queries/memory-graph/fact-lifecycle";
import { searchFacts } from "@tedix/db/queries/memory-graph/fact-search";
import { recalculateExpertise } from "@tedix/db/queries/memory-graph/expertise";
import {
	getOrCreateDomain,
	listDomains,
} from "@tedix/db/queries/memory-graph/domains";
import { withOrg } from "../../org-scope";
import { authed } from "./policy-operations";

export const reflect = authed.reflect
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;

		if (input.scope === "domain" && !input.domain?.trim()) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"domain is required for scope=domain",
			);
		}
		const tediId = input.tediId;
		const domainId = input.domain
			? (
					await getOrCreateDomain(
						context.db,
						{ organizationId: orgId },
						input.domain,
					)
				).id
			: undefined;
		// Match the existing workflow's bounded fact selection, including its
		// shared search ordering. Never scan every domain for a recent request.
		const selectedFacts = await searchFacts(context.db, {
			organizationId: orgId,
			tediId,
			domainId,
			limit: input.scope === "full" ? 500 : 100,
		});
		const factIds = selectedFacts.map((fact) => fact.id);
		const filterOpts = { tediId, domainId, factIds };

		// Detect and fix confidence collapse before doing anything else
		const resetCount = await resetCollapsedConfidence(
			context.db,
			{ organizationId: orgId },
			0.8,
			factIds,
		);
		if (resetCount > 0) {
			console.warn(
				`[MemoryGraph] Reset ${resetCount} facts from confidence collapse`,
			);
		}
		const totalBefore = selectedFacts.length;
		// Time-based decay: only stale facts, max once/day per fact
		const decayed = await decayConfidence(
			context.db,
			{ organizationId: orgId },
			0.99,
			0.1,
			filterOpts,
		);
		const { count: archivedCount, archivedIds } = await archiveLowConfidence(
			context.db,
			{ organizationId: orgId },
			0.2,
			filterOpts,
		);

		// Create edges between unlinked facts in the same domain
		let edgesCreated = 0;
		const MAX_NEW_EDGES = 5;
		const archived = new Set(archivedIds);
		const domainGroups = new Map<string, typeof selectedFacts>();
		for (const fact of selectedFacts) {
			if (!fact.domainId || archived.has(fact.id)) continue;
			const group = domainGroups.get(fact.domainId) ?? [];
			// Preserve the existing per-domain cap; one batch then needs at
			// most 100 bound IDs across the helper's two edge directions.
			if (group.length < 50) group.push(fact);
			domainGroups.set(fact.domainId, group);
		}
		const allDomains = domainGroups.size
			? await listDomains(context.db, { organizationId: orgId })
			: [];
		for (const [domainId, domainFacts] of domainGroups) {
			if (edgesCreated >= MAX_NEW_EDGES) break;
			if (domainFacts.length < 2) continue;
			const domain = allDomains.find((domain) => domain.id === domainId);
			if (!domain) continue;
			const edges = await getEdgesForFacts(
				context.db,
				{ organizationId: orgId },
				domainFacts.map((fact) => fact.id),
			);
			const linkedPairs = new Set(
				edges.map((edge) =>
					[edge.sourceFactId, edge.targetFactId].sort().join(":"),
				),
			);

			// Find unlinked pairs and create edges (up to cap)
			for (
				let i = 0;
				i < domainFacts.length && edgesCreated < MAX_NEW_EDGES;
				i++
			) {
				for (
					let j = i + 1;
					j < domainFacts.length && edgesCreated < MAX_NEW_EDGES;
					j++
				) {
					const pairKey = [domainFacts[i]!.id, domainFacts[j]!.id]
						.sort()
						.join(":");
					if (!linkedPairs.has(pairKey)) {
						await createEdge(
							context.db,
							{ organizationId: orgId },
							{
								id: crypto.randomUUID(),
								sourceFactId: domainFacts[i]!.id,
								targetFactId: domainFacts[j]!.id,
								relationType: "related_to",
								strength: 0.5,
								context: `same_domain:${domain.name}`,
							},
						);
						linkedPairs.add(pairKey);
						edgesCreated++;
					}
				}
			}
		}

		// Recalculate expertise per domain; D1 triggers project the changes.
		let expertiseUpdated = 0;
		if (tediId) {
			for (const domain of allDomains.filter((domain) =>
				domainGroups.has(domain.id),
			)) {
				try {
					await recalculateExpertise(
						context.db,
						{ organizationId: orgId },
						tediId,
						domain.id,
					);
					expertiseUpdated++;
				} catch (e) {
					console.warn(
						"[MemoryGraph] Expertise recalculation failed for domain",
						{ id: domain.id, exception: safeExceptionTopology(e) },
					);
				}
			}
		}
		return {
			factsReviewed: totalBefore,
			edgesCreated,
			factsArchived: archivedCount,
			confidenceUpdated: decayed,
			summary: `Reviewed ${totalBefore} facts. Decayed ${decayed} stale facts (×0.99/day, 7d threshold). Archived ${archivedCount} low-confidence facts.${edgesCreated > 0 ? ` Created ${edgesCreated} same-domain edges.` : ""}${resetCount > 0 ? ` Reset ${resetCount} collapsed facts to 0.8.` : ""}${expertiseUpdated > 0 ? ` Recalculated expertise for ${expertiseUpdated} domains.` : ""}`,
		};
	});
