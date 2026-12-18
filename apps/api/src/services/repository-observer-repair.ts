import { ORPCError, createRouterClient } from "@orpc/server";
import { lessonMatches } from "@tedix/context-core/situational-recall";
import { claimRepositoryRepair } from "@tedix/db/queries/repository-observer-claims";
import type { BaseContext } from "../rpc/orpc";
import { skillsContractRouter } from "../rpc/routers/cognitive";
import { observerId, ownedObservation } from "./repository-observer-config";

export function repairPathsAllowed(paths: string[], allowedPaths: string[]) {
	return (
		paths.length > 0 &&
		paths.every(
			(path) =>
				!path.startsWith("/") &&
				!path.split("/").includes("..") &&
				!path.includes("\\") &&
				!/(^|\/)(\.env(?:\.|$)|\.dev\.vars|secrets?(?:\.|\/|$)|credentials?(?:\.|\/|$)|production-overlay\.json|wrangler\.jsonc|cloudflare\.config\.ts)/i.test(
					path,
				) &&
				!/(^|\/)(\.github|configuration|drizzle)(\/|$)|\.(pem|key|p12|pfx|tfstate)$/i.test(
					path,
				) &&
				lessonMatches({ pathGlobs: allowedPaths }, { paths: [path] }),
		)
	);
}

export async function dispatchObserverRepair(
	context: BaseContext,
	orgId: string,
	input: { observationId: string; lessonId: string; paths: string[] },
) {
	const { row, config } = await ownedObservation(
		context,
		orgId,
		input.observationId,
	);
	const recipe = config.repairs.find(
		(r) => r.lessonId === input.lessonId && r.autoFixable,
	);
	const report = (row.metadata?.latestReport ?? row.metadata?.report) as
		| { lessons?: { lessonId: string; verdict: string }[] }
		| undefined;
	const verdict = report?.lessons?.find(
		(l) => l.lessonId === recipe?.lessonId,
	)?.verdict;
	const red =
		(row.metadata?.event as { kind?: string } | undefined)?.kind === "ship_red";
	const permitted =
		recipe &&
		(recipe.kind === "retry"
			? red &&
				(verdict === "applied" || verdict === "not_applied") &&
				input.paths.length === 0
			: verdict === "not_applied" &&
				repairPathsAllowed(input.paths, recipe.allowedPaths));
	if (!recipe || !permitted)
		throw new ORPCError("FORBIDDEN", {
			message:
				"Repair requires a configured auto-fixable lesson and safe source paths or an unchanged failed-candidate retry",
		});
	const recipeKey = await observerId(
		JSON.stringify({ recipe, paths: input.paths }),
	);
	if (
		!(await claimRepositoryRepair(
			context.db,
			orgId,
			row.id,
			input.lessonId,
			recipeKey,
			recipe.kind,
		))
	)
		throw new ORPCError("CONFLICT", {
			message: "This incident already used its one repair attempt",
		});
	if (recipe.kind === "retry")
		return {
			runId: `retry-request:${row.id}`,
			status: "awaiting_ops_delivery",
		};
	return createRouterClient(skillsContractRouter, { context }).runWorkflow({
		skillId: recipe.skillId,
		expectedSkillRevision: recipe.skillRevision,
		tediId: config.ownerTediId,
		idempotencyKey: `observer-repair:${row.id}`,
		params: {
			observationId: row.id,
			lessonId: input.lessonId,
			paths: input.paths,
			requiredCommitTrailer: `Repair-Observation: ${row.id}`,
			event: row.metadata?.event,
			diagnosis: row.metadata?.report,
		},
	});
}
