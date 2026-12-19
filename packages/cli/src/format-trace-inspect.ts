import { isRecord } from "@tedix/api-contract/utils/is-record";

import type { TerminalOutput } from "./format";
import { formatDuration } from "./format-colors";
import { classifyEventCard, humanizeEventLabel } from "./format-events";
import {
	type InspectBundle,
	type InspectViewOptions,
	arrayValue,
	printReadPayload,
	printSummary,
	printUnknownPayload,
} from "./format-payloads";
import { stringValue } from "./home-payload-string";
import type { HomeRunEvent } from "./home-run-events";

export function errorText(error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error);
	// Strip all leading oRPC/JSON-RPC code prefixes in a loop so stacked
	// prefixes (e.g. "BAD_REQUEST: NOT_FOUND: msg") are all removed.
	const PREFIX_RE =
		/^(BAD_REQUEST|NOT_FOUND|FORBIDDEN|UNAUTHORIZED|CONFLICT|INTERNAL_SERVER_ERROR|MCP error -?\d+):\s*/;
	let msg = raw.trim();
	let prev: string;
	do {
		prev = msg;
		msg = msg.replace(PREFIX_RE, "").trim();
	} while (msg !== prev);
	return msg;
}

function inspectTraceValue(value: unknown): Record<string, unknown> | null {
	if (!isRecord(value)) return null;
	return isRecord(value.trace) ? value.trace : value;
}

/**
 * Match a `--branch <id>` selector against one of a branch's identifying ids.
 * Exact match always wins; selectors of 4+ chars also match by prefix/suffix
 * in either direction, so both a copied id fragment and a longer/full child
 * branch id select the branch (branch rows may store a shortened form).
 */
export function branchIdMatches(value: unknown, selector: string): boolean {
	if (typeof value !== "string" || value.length === 0) return false;
	if (value === selector) return true;
	if (Math.min(value.length, selector.length) < 4) return false;
	return (
		value.startsWith(selector) ||
		value.endsWith(selector) ||
		selector.startsWith(value) ||
		selector.endsWith(value)
	);
}

function inspectTraceBranches(
	trace: Record<string, unknown>,
	branch?: string,
): Record<string, unknown>[] {
	const branches = Array.isArray(trace.branches)
		? trace.branches.filter(isRecord)
		: [];
	if (!branch) return branches;
	return branches.filter((item) =>
		[item.childRunId, item.delegatedTediId, item.workItemId].some((value) =>
			branchIdMatches(value, branch),
		),
	);
}

function stringArray(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string")
		: [];
}

/** Compact, stable projection for humans and selectively filtered JSON. */
export function inspectTraceProjection(
	bundle: InspectBundle,
	options: InspectViewOptions = {},
): Record<string, unknown> | null {
	const trace = inspectTraceValue(bundle.convergedTrace);
	if (!trace) return null;
	const branches = inspectTraceBranches(trace, options.branch).map(
		(branch) => ({
			delegatedTediId: branch.delegatedTediId ?? null,
			childRunId: branch.childRunId ?? null,
			workItemId: branch.workItemId ?? null,
			status: branch.status ?? "unknown",
			complete: branch.evidenceAvailable === true && branch.truncated !== true,
			events: stringArray(branch.eventIds).length,
			tools: stringArray(branch.toolEventIds).length,
			workstations: stringArray(branch.workstationEventIds).length,
			artifacts: stringArray(branch.artifactIds).length,
			...(options.events
				? {
						eventIds: stringArray(branch.eventIds),
						toolEventIds: stringArray(branch.toolEventIds),
					}
				: {}),
			...(options.workstations
				? { workstationEventIds: stringArray(branch.workstationEventIds) }
				: {}),
			...(options.artifacts
				? { artifactIds: stringArray(branch.artifactIds) }
				: {}),
		}),
	);
	return {
		homeRunId: trace.homeRunId ?? bundle.homeRunId,
		status: trace.status ?? bundle.summary?.status ?? "unknown",
		complete: trace.complete === true,
		gaps: stringArray(trace.gaps),
		health: isRecord(trace.health) ? trace.health : null,
		latency: isRecord(trace.latency) ? trace.latency : null,
		traceBundleId: trace.traceBundleId ?? null,
		branches,
		wakeReceipts: Array.isArray(trace.wakeReceipts)
			? trace.wakeReceipts.length
			: 0,
		synthesis: Array.isArray(trace.synthesis) ? trace.synthesis.length : 0,
		...(options.events
			? {
					parentEventIds: stringArray(trace.parentEventIds),
					eventIds: isRecord(trace.eventIds) ? trace.eventIds : {},
				}
			: {}),
		...(options.artifacts
			? { artifactIds: stringArray(trace.artifactIds) }
			: {}),
	};
}

// Runtime event ids carry their kind in the id suffix after the child run id.
// Shapes (see apps/tedi-runtime/src/do.ts and packages/mcp-client-core):
//   {runId}:tool.N.started|completed|failed
//   {runId}:step:N:{seq}          {runId}:directives:{seq}
//   {runId}:emptystop:N           {runId}:retry:N:{seq}
//   {runId}:progress:N:{seq}      {runId}:durable-code:…
//   {runId}:chat-recovery:…       {runId}:compaction:…
const EVENT_ID_GROUPS: ReadonlyArray<{ label: string; re: RegExp }> = [
	{ label: "tool.started", re: /:tool\.\d+\.started$/ },
	{ label: "tool.completed", re: /:tool\.\d+\.completed$/ },
	{ label: "tool.failed", re: /:tool\.\d+\.failed$/ },
	{ label: "step", re: /:step:/ },
	{ label: "directives", re: /:directives:/ },
	{ label: "emptystop", re: /:emptystop:/ },
	{ label: "retry", re: /:retry:/ },
	{ label: "progress", re: /:progress:/ },
	{ label: "durable-code", re: /:durable-code:/ },
	{ label: "chat-recovery", re: /:chat-recovery:/ },
	{ label: "compaction", re: /:compaction:/ },
];

/**
 * Group raw runtime event ids into a compact `kind ×count` summary line —
 * the readable fallback when the branch's events cannot be hydrated to full
 * event rows. Exported for tests.
 */
export function summarizeEventIdGroups(ids: string[]): string {
	const counts = new Map<string, number>();
	for (const id of ids) {
		const group =
			EVENT_ID_GROUPS.find(({ re }) => re.test(id))?.label ?? "other";
		counts.set(group, (counts.get(group) ?? 0) + 1);
	}
	return [...counts.entries()]
		.map(([label, count]) => `${label} ×${count}`)
		.join(" · ");
}

/**
 * Hydrate a branch's event ids to full event rows from the bundle's
 * childEvidence lane, when that lane covers this branch's child run (the
 * inspect bundle only fetches evidence for the run's direct delegation).
 * Returns null when hydration is unavailable so the caller can fall back to
 * the grouped id summary.
 */
function branchEvidenceEvents(
	bundle: InspectBundle,
	childRunId: string | undefined,
): HomeRunEvent[] | null {
	if (!childRunId || !isRecord(bundle.childEvidence)) return null;
	const evidence = isRecord(bundle.childEvidence.evidence)
		? bundle.childEvidence.evidence
		: null;
	if (!evidence || stringValue(evidence.childRunId) !== childRunId) return null;
	const events = arrayValue(evidence.events);
	if (events.length === 0) return null;
	return events.map((event, index) => ({
		createdAt: stringValue(event.createdAt),
		id: stringValue(event.id),
		kind: stringValue(event.kind),
		offset: String(index),
		payload: event.payload,
	}));
}

/** One readable activity row per hydrated branch event: marker + kind/tool + timestamp. */
function renderBranchEventRow(event: HomeRunEvent): string {
	const { marker } = classifyEventCard(event.kind ?? "");
	return [`  ${marker} ${humanizeEventLabel(event)}`, event.createdAt]
		.filter(Boolean)
		.join("  ");
}

function printCompactInspectTrace(
	bundle: InspectBundle,
	options: InspectViewOptions,
	sink: TerminalOutput = console,
): void {
	const projection = inspectTraceProjection(bundle, options);
	if (!projection) {
		sink.log(bundle.convergedTraceError ?? "Trace evidence is unavailable.");
		return;
	}
	sink.log(
		`${projection.status} · ${projection.complete ? "complete" : "incomplete"} · ${isRecord(projection.health) ? String(projection.health.status ?? "unknown") : "unknown"} health · ${Array.isArray(projection.branches) ? projection.branches.length : 0} branch(es)`,
	);
	const gaps = stringArray(projection.gaps);
	if (gaps.length > 0) sink.log(`Gaps: ${gaps.join(", ")}`);
	const latency = isRecord(projection.latency) ? projection.latency : null;
	if (latency) {
		const parent =
			typeof latency.parentElapsedMs === "number"
				? formatDuration(latency.parentElapsedMs)
				: "n/a";
		const wake =
			typeof latency.maxWakeQueueMs === "number"
				? formatDuration(latency.maxWakeQueueMs)
				: "n/a";
		const convergence =
			typeof latency.finalWakeToSynthesisMs === "number"
				? formatDuration(latency.finalWakeToSynthesisMs)
				: "n/a";
		sink.log(
			`Latency: ${parent} total · ${wake} wake max · ${convergence} final wake → synthesis`,
		);
	}
	for (const item of Array.isArray(projection.branches)
		? projection.branches.filter(isRecord)
		: []) {
		sink.log(
			`- ${String(item.delegatedTediId ?? "tedi")} · ${String(item.status ?? "unknown")} · ${String(item.childRunId ?? "no child run")}`,
		);
		sink.log(
			`  ${String(item.events ?? 0)} events · ${String(item.tools ?? 0)} tools · ${String(item.workstations ?? 0)} workstation · ${String(item.artifacts ?? 0)} artifacts`,
		);
		if (options.events) {
			// Prefer hydrated event rows (kind + tool name + timestamp) from the
			// childEvidence lane; fall back to a compact per-kind count summary
			// parsed from the raw event ids. Never dump flat id joins — they are
			// unreadable. (--json keeps the raw eventIds/toolEventIds arrays.)
			const eventIds = stringArray(item.eventIds);
			const hydrated = branchEvidenceEvents(
				bundle,
				typeof item.childRunId === "string" ? item.childRunId : undefined,
			);
			if (hydrated) {
				for (const event of hydrated) sink.log(renderBranchEventRow(event));
			} else if (eventIds.length > 0) {
				sink.log(
					`  events (${eventIds.length}): ${summarizeEventIdGroups(eventIds)}`,
				);
			} else {
				sink.log("  events: none");
			}
		}
		if (options.workstations) {
			sink.log(
				`  workstation ids: ${stringArray(item.workstationEventIds).join(", ") || "none"}`,
			);
		}
		if (options.artifacts) {
			sink.log(
				`  artifact ids: ${stringArray(item.artifactIds).join(", ") || "none"}`,
			);
		}
	}
	if (options.branch && (projection.branches as unknown[]).length === 0) {
		sink.log(`No branch matched ${options.branch}.`);
		// List what IS selectable so the operator doesn't have to re-run --trace.
		const trace = inspectTraceValue(bundle.convergedTrace);
		const available = trace ? inspectTraceBranches(trace) : [];
		if (available.length > 0) {
			sink.log("Available branches:");
			for (const branch of available) {
				const ids = [
					stringValue(branch.childRunId),
					stringValue(branch.delegatedTediId),
					stringValue(branch.workItemId),
				].filter((id): id is string => typeof id === "string");
				sink.log(`  ${ids.join(" · ") || "(no ids)"}`);
			}
		}
	}
}

export function printInspectBundle(
	bundle: InspectBundle,
	json: boolean,
	options: InspectViewOptions = {},
	sink: TerminalOutput = console,
) {
	if (json) {
		if (options.trace) {
			const trace = inspectTraceValue(bundle.convergedTrace);
			if (trace && options.branch) {
				sink.log(
					JSON.stringify(
						{ ...trace, branches: inspectTraceBranches(trace, options.branch) },
						null,
						2,
					),
				);
				return;
			}
			sink.log(JSON.stringify(trace ?? null, null, 2));
			return;
		}
		const selected =
			options.branch ||
			options.events ||
			options.artifacts ||
			options.workstations
				? inspectTraceProjection(bundle, options)
				: bundle;
		sink.log(JSON.stringify(selected, null, 2));
		return;
	}

	// --branch scopes the text output to the selected branch: skip the full
	// Home-run summary and mark the active filter in the section header.
	if (options.branch) {
		sink.log(`\n== Execution trace · branch ${options.branch} ==`);
	} else {
		sink.log("\n== Home run ==");
		if (bundle.summary)
			printSummary(bundle.summary, false, { enabled: false }, sink);
		else printReadPayload(bundle.run, false, sink);
		sink.log("== Execution trace ==");
	}
	if (options.trace && bundle.convergedTrace) {
		const trace = inspectTraceValue(bundle.convergedTrace);
		printUnknownPayload(
			trace && options.branch
				? { ...trace, branches: inspectTraceBranches(trace, options.branch) }
				: bundle.convergedTrace,
			false,
			sink,
		);
	} else {
		printCompactInspectTrace(bundle, options, sink);
	}
	sink.log(
		"Use --trace for the full graph or --events, --artifacts, --workstations, and --branch <id> for focused evidence.",
	);
}
