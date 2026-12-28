import type { CommandContext, HomeOps } from "./command-types";
import type { InspectBundle } from "./format-payloads";
import { errorText } from "./format-trace-inspect";
import type { TedixHomeClient } from "./home-client";
import { summarizeHomePayload } from "./home-payload";
import { inPool } from "./learn-context-candidates";
import type { CliOptions } from "./shared";
import type { ColorMode } from "./terminal";
import { sendOne } from "./turn";

/** Reads in flight at once, so one slow trace holds a slot, not the inspection. */
const INSPECT_READ_CONCURRENCY = 3;

type InspectLaneName =
	| "traceBundles"
	| "convergedTrace"
	| "childTree"
	| "childEvidence"
	| "tediTraceBundles";

interface InspectLane {
	name: InspectLaneName;
	read: () => Promise<unknown>;
	error?: string;
	payload?: unknown;
}

async function inspectKernelRun(
	client: TedixHomeClient,
	options: CliOptions,
	homeRunId: string,
): Promise<InspectBundle> {
	const run = await client.readHomeRun(homeRunId);
	const summary = summarizeHomePayload(run);
	const bundle: InspectBundle = { homeRunId, run, summary };

	const lanes: InspectLane[] = [
		{
			name: "traceBundles",
			read: () =>
				client.listKernelTraceBundles({
					limit: options.limit ?? 20,
					runId: homeRunId,
					...(options.harnessVersionId
						? { harnessVersionId: options.harnessVersionId }
						: {}),
				}),
		},
		{ name: "convergedTrace", read: () => client.readHomeTrace(homeRunId) },
	];

	if (summary?.conversationId) {
		const conversationId = summary.conversationId as string;
		lanes.push({
			name: "childTree",
			read: () =>
				client.readChildRunTree({ conversationId, limit: options.limit }),
		});
	}

	if (summary?.delegatedTediId && summary.childRunId) {
		const childRunId = summary.childRunId as string;
		const delegatedTediId = summary.delegatedTediId as string;
		lanes.push(
			{
				name: "childEvidence",
				read: () =>
					client.readChildRunEvidence({
						childRunId,
						delegatedTediId,
						artifactLimit: options.artifactLimit,
						limit: options.limit,
					}),
			},
			// The delegated tedi's OWN trace bundles (per-step usage,
			// rationale/artifact ids, bundleUri) — the tedi-side half of the chain.
			// Served via the same gateway's Home MCP surface.
			{
				name: "tediTraceBundles",
				read: () =>
					client.readDelegatedTediTraces({
						tediId: delegatedTediId,
						runId: childRunId,
						limit: options.limit ?? 10,
					}),
			},
		);
	}

	// Without the run's own fields there is no child to ask for. Say so, or the
	// missing sections read as a run that delegated nothing.
	if (!summary) {
		const unread = "the run was too large to read, so its children are unknown";
		bundle.childTreeError = unread;
		bundle.childEvidenceError = unread;
		bundle.tediTraceBundlesError = unread;
	}

	await inPool(lanes, INSPECT_READ_CONCURRENCY, async (lane) => {
		try {
			lane.payload = await lane.read();
		} catch (error) {
			lane.error = errorText(error);
		}
	});

	// Copy in lane order, not completion order, so JSON output stays stable.
	for (const { name, payload, error } of lanes) {
		if (payload !== undefined) bundle[name] = payload;
		if (error) bundle[`${name}Error`] = error;
	}
	return bundle;
}

export function buildOps(
	client: TedixHomeClient,
	options: CliOptions,
	color: ColorMode,
): HomeOps {
	return {
		childEvidence: (input) =>
			client.readChildRunEvidence({
				...input,
				artifactLimit: options.artifactLimit,
				limit: options.limit,
			}),
		childTree: (conversationId) =>
			client.readChildRunTree({ conversationId, limit: options.limit }),
		inspect: (homeRunId) => inspectKernelRun(client, options, homeRunId),
		send: (content) => sendOne(client, options, color, content),
	};
}

export function buildContext(
	client: TedixHomeClient,
	ops: HomeOps,
	options: CliOptions,
	color: ColorMode,
): CommandContext {
	return {
		channel: options.channel,
		client,
		color,
		conversationId: options.conversationId,
		cursor: options.cursor,
		offset: options.offset,
		follow: options.follow,
		goalBudgetUsd: options.goalBudgetUsd,
		goalCondition: options.goalCondition,
		goalEvaluator: options.goalEvaluator,
		goalMaxTurns: options.goalMaxTurns,
		goalObjectiveId: options.goalObjectiveId,
		harnessVersionId: options.harnessVersionId,
		includeArchived: options.includeArchived,
		inspectView: options.inspectView,
		json: options.json,
		limit: options.limit,
		ops,
		poll: options.poll,
		pollIntervalMs: options.pollIntervalMs,
		positionals: options.positionals,
		search: options.search,
	};
}
