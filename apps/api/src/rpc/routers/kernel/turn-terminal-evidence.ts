import type { HarnessSubjectVersion } from "@tedix/api-contract/schemas/harness-version";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { KernelResult } from "./kernel-types";
import type {
	KernelTurnWorkDeps,
	KernelTurnWorkInput,
} from "./turn-work-contracts";

export function durationMs(startedAt: string, endedAt: string): number | null {
	const started = Date.parse(startedAt);
	const ended = Date.parse(endedAt);
	if (!Number.isFinite(started) || !Number.isFinite(ended)) return null;
	return Math.max(0, ended - started);
}

export function summaryExcerpt(
	content: string | null | undefined,
): string | null {
	const trimmed = content?.trim();
	if (!trimmed) return null;
	return trimmed.length > 500 ? `${trimmed.slice(0, 497)}...` : trimmed;
}

/**
 * Compact route-decision snapshot for the durable event ledger. The full
 * decision stays on the run row (`metadata.kernelRoute`); this payload is small
 * by design: no answer text, no tool args, no message bodies, rationale capped
 * at ~300 chars. Optional keys (targetTediId/workflowHint) are omitted rather
 * than null when inapplicable. Why it exists:
 * `docs/engineering/cognition/kernel-execution-model.md`.
 */
export function compactRouteDecision(
	route: KernelResult["route"] | null | undefined,
): Record<string, unknown> | null {
	if (!route) return null;
	const rationale =
		typeof route.rationale === "string" ? route.rationale.trim() : "";
	return {
		routeKind: route.routeKind,
		confidence: typeof route.confidence === "number" ? route.confidence : null,
		...(route.routeDecision ? { routeDecision: route.routeDecision } : {}),
		effortClass: route.effortClass ?? null,
		...(route.targetTediId ? { targetTediId: route.targetTediId } : {}),
		...(route.workflowHint ? { workflowHint: route.workflowHint } : {}),
		rationale:
			rationale.length > 300 ? `${rationale.slice(0, 297)}...` : rationale,
	};
}

export function prepareTurnTerminalEvidence(
	deps: KernelTurnWorkDeps,
	input: Pick<KernelTurnWorkInput, "organizationId" | "createdAt">,
	kernelResult: KernelResult | null,
) {
	const { organizationId, createdAt } = input;
	// The streamed pass is over: persist the trailing answer/rationale partial
	// now, before `settledAt` is read below, so the last delta row sorts ahead
	// of `message.completed` instead of ~0.8s behind it (see the dep's doc).
	if (deps.flushStreamedProgress) {
		try {
			deps.flushStreamedProgress();
		} catch {
			// Advisory only — never let a progress sink break the turn.
		}
	}
	// Harness evidence v1:
	// the route planner stamps a deterministic content-hash `routerVersion` on
	// every successful decision (route-planner.ts → StampedKernelRouteDecision).
	// Lift it to a top-level key on the run/event metadata so persisted evidence
	// is groupable by router version without descending into the nested
	// `kernelRoute` object. JSON-only — no schema change (the runtime D1 tables
	// have no `harness_version_id` column; that's a parked schema slice). The
	// static `KernelResult.route` type is `KernelRouteDecision` and does not
	// surface `routerVersion` (it is stamped post-parse, server-side), so we
	// read it defensively and fail soft: absent/non-string ⇒ null, never throw.
	// Null/absent on answer-less or error turns is backward compatible.
	const routerVersion: string | null = (() => {
		const candidate = (kernelResult?.route as { routerVersion?: unknown })
			?.routerVersion;
		return typeof candidate === "string" ? candidate : null;
	})();
	// Started here, resolved right before the terminal metadata needs it: the
	// ensure is its own D1 round trip and nothing between here and the terminal
	// writes reads it, so it overlaps the write-proposal / dispatch work instead
	// of serializing ahead of it. Fail-soft: null on any failure, never throws.
	const kernelHarnessVersionWork: Promise<HarnessSubjectVersion | null> =
		routerVersion && deps.ensureKernelHarnessVersion
			? Promise.resolve()
					.then(() =>
						deps.ensureKernelHarnessVersion?.({
							organizationId,
							routerVersion,
							createdAt,
						}),
					)
					.then((ensured) => ensured?.version ?? null)
					.catch((error: unknown) => {
						console.warn({
							component: "kernel.turn_work",
							event: "harness_version_ensure_failed",
							error: safeExceptionTopology(error),
						});
						return null;
					})
			: Promise.resolve(null);
	return { routerVersion, kernelHarnessVersionWork };
}
