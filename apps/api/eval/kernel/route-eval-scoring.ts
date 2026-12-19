import {
	KernelRouteDecisionSchema,
	normalizeRouteDecisionCandidate,
} from "../../src/rpc/routers/kernel/route-schema";
import type { Scenario } from "./route-eval-fixtures";

interface DecisionScore {
	schemaOk: boolean;
	routeOk: boolean;
	targetOk: boolean | null;
	checkOk: boolean | null;
	routeKind: string | null;
}

export interface AttemptResult extends DecisionScore {
	scenarioId: string;
	trap: boolean;
	latencyMs: number;
	outputTokens: number | null;
}

// Match the route planner's fence stripping, normalization and validation.
function parseDecision(raw: string) {
	const cleaned = raw
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/\s*```$/i, "")
		.trim();
	const start = cleaned.indexOf("{");
	const end = cleaned.lastIndexOf("}");
	const candidate =
		start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned;
	let obj: unknown;
	try {
		obj = JSON.parse(candidate);
	} catch {
		return null;
	}
	const parsed = KernelRouteDecisionSchema.safeParse(
		normalizeRouteDecisionCandidate(obj),
	);
	return parsed.success ? parsed.data : null;
}

export function scoreDecision(
	scenario: Scenario,
	raw: string | null,
	errorRoute: string | null = null,
): DecisionScore {
	const decision = raw === null ? null : parseDecision(raw);
	const schemaOk = decision !== null;
	return {
		schemaOk,
		routeOk:
			schemaOk && scenario.expectRoutes.includes(decision.routeKind ?? ""),
		targetOk: scenario.expectTarget
			? schemaOk && decision.targetTediId === scenario.expectTarget
			: null,
		checkOk: scenario.check ? schemaOk && scenario.check(decision) : null,
		routeKind: decision?.routeKind ?? errorRoute,
	};
}

export function passedAttempt(result: AttemptResult): boolean {
	return (
		result.schemaOk &&
		result.routeOk &&
		result.targetOk !== false &&
		result.checkOk !== false
	);
}

function pct(n: number, d: number): string {
	return d === 0 ? "—" : `${Math.round((n / d) * 100)}%`;
}

export function summarizeModel(model: string, results: AttemptResult[]) {
	const total = results.length;
	const schemaOk = results.filter((r) => r.schemaOk).length;
	const routeOk = results.filter((r) => r.routeOk).length;
	const targeted = results.filter((r) => r.targetOk !== null);
	const targetOk = targeted.filter((r) => r.targetOk === true).length;
	const trapResults = results.filter((r) => r.trap);
	const trapOk = trapResults.filter(
		(r) => r.schemaOk && r.routeOk && r.checkOk !== false,
	).length;
	const passAll = results.filter(passedAttempt).length;
	const meanLatency = Math.round(
		results.reduce((sum, r) => sum + r.latencyMs, 0) / total,
	);
	return {
		model,
		pass: pct(passAll, total),
		schema: pct(schemaOk, total),
		route: pct(routeOk, total),
		target: pct(targetOk, targeted.length),
		traps: pct(trapOk, trapResults.length),
		meanMs: meanLatency,
	};
}
