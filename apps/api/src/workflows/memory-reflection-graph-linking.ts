import type { WorkflowStep } from "cloudflare:workers";
import type { DbClient } from "@tedix/db/client";
import { autoLinkFactsWithJev } from "../services/jev-graph-auto-linking";

/** Canonical edge cap; paid pair judgments have their own smaller service budget. */
const AUTO_LINK_MAX_EDGES_PER_RUN = 50;

/** Keep semantic linking inside the same finite reflection selection. */
export function reflectionAutoLinkScope(
	organizationId: string,
	tediId: string | undefined,
	facts: readonly { id: string }[],
) {
	return {
		organizationId,
		tediId,
		factIds: facts.slice(0, 80).map((fact) => fact.id),
	};
}

/** Optional graph enrichment must not abort lifecycle maintenance or replay paid judgments. */
export function linkReflectedFacts(input: {
	step: WorkflowStep;
	db: DbClient;
	env: CloudflareEnv;
	organizationId: string;
	tediId: string | undefined;
	instanceId: string;
	facts: readonly { id: string }[];
}) {
	const { step, db, env, organizationId, tediId, instanceId, facts } = input;
	return step.do(
		"auto-link-domains",
		{ retries: { limit: 0, delay: "5 seconds" }, timeout: "2 minutes" },
		async () => {
			try {
				const result = await autoLinkFactsWithJev({
					db,
					env,
					context: {
						organizationId,
						tediId,
						runId: instanceId,
						sessionKey: `reflection:${instanceId}`,
					},
					scope: reflectionAutoLinkScope(organizationId, tediId, facts),
					maxEdges: AUTO_LINK_MAX_EDGES_PER_RUN,
				});
				return { ...result, failed: false };
			} catch {
				// Prior pairs may already have persisted. The failure flag indicates
				// that partial counts are unavailable, even with zero counters.
				console.warn(
					"[Reflection] graph linking interrupted; continuing lifecycle maintenance; partial counts unavailable",
				);
				return {
					proposals: [],
					edgesCreated: 0,
					judgments: 0,
					domainsScanned: 0,
					failed: true,
				};
			}
		},
	);
}
