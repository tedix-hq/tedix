import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { redactAgentMessage } from "./agent-failure";
import type { Receipt } from "./lane-receipts";

const WINDOW_MS = 30 * 60_000;
const STATE_FILE = "route-health.state";

type RouteResult = {
	attemptId: string;
	executor: string;
	model: string | null;
	at: number;
	failed: boolean;
	reason?: string;
};

export type RouteBackoff = { until: number; reason?: string };

/** Read only the health journals when rechecking a route just before launch. */
export function localRouteBackoffs(directory: string, now: number) {
	const parent = dirname(directory);
	const directories =
		basename(parent) === "dispatchers"
			? readdirSync(parent, { withFileTypes: true })
					.filter((entry) => entry.isDirectory())
					.map((entry) => join(parent, entry.name))
			: [directory];
	return routeBackoffs(
		directories.flatMap((dir) => readRouteResults(dir, now)),
		now,
	);
}

export function readRouteResults(
	directory: string,
	now: number,
): RouteResult[] {
	try {
		const results = JSON.parse(
			readFileSync(join(directory, STATE_FILE), "utf8"),
		) as RouteResult[];
		// A still-active backoff may have been triggered by a failure almost
		// 30 minutes ago and a preceding failure almost 60 minutes ago.
		return results.filter(({ at }) => at > now - 2 * WINDOW_MS && at <= now);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

export function recordRouteResult(
	directory: string,
	receipt: Receipt,
	now: number,
) {
	const { attemptId, routing, outcome, failure } = receipt;
	const executor = routing?.executor;
	const model = routing?.configuredModel ?? receipt.model ?? null;
	if (!attemptId || typeof executor !== "string") return;
	if (model !== null && typeof model !== "string") return;
	const failed =
		outcome === "expired" ||
		(outcome === "failed" &&
			(failure?.source === "runner" || failure?.source === "tedix"));
	if (routing?.capacityRefused === true) return; // Provider capacity has its own backoff.
	// The agent's turn is over; a refused result or a push that did not land
	// says nothing about the route.
	if (failure?.step === "settlement_refused" || failure?.step === "push")
		return;
	if (
		failed &&
		(failure?.category === "credential_exchange" ||
			failure?.category === "credential_expired" ||
			failure?.category === "provider_process_exited" ||
			failure?.category === "invalid_command_line")
	)
		return;
	if (!failed && outcome !== "succeeded" && outcome !== "landed_unverified")
		return;
	const at = receipt.routeHealthAt ?? now;
	if (at <= now - 2 * WINDOW_MS) return;

	// Each runner writes its own journal. Its peers see the complete old or
	// new file, and the Attempt remains counted even if a retry replaces its receipt.
	const results = readRouteResults(directory, now);
	if (results.some((result) => result.attemptId === attemptId)) return;
	const detail = failure?.detail ?? receipt.note;
	const reason = failed
		? redactAgentMessage(
				[failure && `${failure.category} at ${failure.step}`, detail]
					.filter(Boolean)
					.join(": ") ||
					outcome ||
					"Infrastructure failure",
			)
		: undefined;
	results.push({ attemptId, executor, model, at, failed, reason });
	const path = join(directory, STATE_FILE);
	writeFileSync(`${path}.tmp`, JSON.stringify(results), { mode: 0o600 });
	renameSync(`${path}.tmp`, path);
}

export function routeBackoffs(results: RouteResult[], now: number) {
	const byExecutor = new Map<string, Map<string | null, RouteBackoff>>();
	const lastFailure = new Map<string, number>();
	const seen = new Set<string>();
	for (const { attemptId, executor, model, at, failed, reason } of results.sort(
		(a, b) => a.at - b.at || Number(a.failed) - Number(b.failed),
	)) {
		if (seen.has(attemptId)) continue;
		seen.add(attemptId);
		const key = JSON.stringify([executor, model]);
		if (!failed) {
			lastFailure.delete(key);
			byExecutor.get(executor)?.delete(model);
			continue;
		}
		const preceding = lastFailure.get(key);
		lastFailure.set(key, at);
		if (
			preceding === undefined ||
			at - preceding >= WINDOW_MS ||
			at + WINDOW_MS <= now
		)
			continue;
		const models = byExecutor.get(executor) ?? new Map();
		models.set(model, { until: at + WINDOW_MS, reason });
		byExecutor.set(executor, models);
	}
	return byExecutor;
}
