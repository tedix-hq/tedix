import { groundedRosterDecision } from "./grounded-roster";
import { executeKernelRoute } from "./kernel-execution";
import { routeKernelTurn } from "./kernel-routing";
import { buildContextManifest, prepareKernelTurn } from "./kernel-setup";
import type { KernelRunner } from "./kernel-types";

/**
 * Plan one Home turn and prepare its reply and dispatch evidence. The runtime
 * owns durable retry and any supervised child dispatch. A null result tells
 * it that the routing model was unavailable.
 */
export const runKernel: KernelRunner = async (args) => {
	const prepared = await prepareKernelTurn(args);
	if (!prepared) return null;

	const pass = await prepared.assemblePass({
		maxPromptTokens: prepared.maxPromptTokens,
	});
	const contextManifest = buildContextManifest(
		pass.context,
		prepared.maxPromptTokens,
	);
	const groundedRosterRoute = groundedRosterDecision(
		args.content,
		pass.context,
	);
	if (groundedRosterRoute) {
		return {
			assistantContent: groundedRosterRoute.answer ?? "",
			route: groundedRosterRoute,
			delegation: null,
			routeUsage: null,
			contextManifest,
		};
	}

	const routed = await routeKernelTurn(args, prepared, pass, contextManifest);
	if (!routed) return null;
	const deferredHistoryCompaction = prepared.prepareDeferredHistoryCompaction(
		routed.context,
		routed.routeUsage,
	);
	const result = await executeKernelRoute(
		args,
		prepared.content,
		routed.context,
		routed.plannedRoute,
		routed.plannerStreamedAnswer,
	);
	return {
		...result,
		routeUsage: routed.routeUsage,
		routeHedge: routed.routeHedge,
		contextManifest: routed.contextManifest,
		traceInput: routed.traceInput,
		deferredHistoryCompaction,
	};
};
