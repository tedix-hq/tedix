import type { CommandContext, HomeOps } from "./command-types";
import type { InspectBundle } from "./format-payloads";
import { errorText } from "./format-trace-inspect";
import type { TedixHomeClient } from "./home-client";
import { summarizeHomePayload } from "./home-payload";
import type { CliOptions } from "./shared";
import type { ColorMode } from "./terminal";
import { sendOne } from "./turn";

async function readInspectLane<T>(
	read: () => Promise<T>,
): Promise<{ error?: string; payload?: T }> {
	try {
		return { payload: await read() };
	} catch (error) {
		return { error: errorText(error) };
	}
}

async function inspectKernelRun(
	client: TedixHomeClient,
	options: CliOptions,
	homeRunId: string,
): Promise<InspectBundle> {
	const run = await client.readHomeRun(homeRunId);
	const summary = summarizeHomePayload(run);
	const bundle: InspectBundle = { homeRunId, run, summary };

	const traceLane = await readInspectLane(() =>
		client.listKernelTraceBundles({
			limit: options.limit ?? 20,
			runId: homeRunId,
			...(options.harnessVersionId
				? { harnessVersionId: options.harnessVersionId }
				: {}),
		}),
	);
	if (traceLane.payload !== undefined) bundle.traceBundles = traceLane.payload;
	if (traceLane.error) bundle.traceBundlesError = traceLane.error;

	const convergedTraceLane = await readInspectLane(() =>
		client.readHomeTrace(homeRunId),
	);
	if (convergedTraceLane.payload !== undefined) {
		bundle.convergedTrace = convergedTraceLane.payload;
	}
	if (convergedTraceLane.error) {
		bundle.convergedTraceError = convergedTraceLane.error;
	}

	if (summary?.conversationId) {
		const conversationId = summary.conversationId as string;
		const treeLane = await readInspectLane(() =>
			client.readChildRunTree({ conversationId, limit: options.limit }),
		);
		if (treeLane.payload !== undefined) bundle.childTree = treeLane.payload;
		if (treeLane.error) bundle.childTreeError = treeLane.error;
	}

	if (summary?.delegatedTediId && summary.childRunId) {
		const childRunId = summary.childRunId as string;
		const delegatedTediId = summary.delegatedTediId as string;
		const evidenceLane = await readInspectLane(() =>
			client.readChildRunEvidence({
				childRunId,
				delegatedTediId,
				artifactLimit: options.artifactLimit,
				limit: options.limit,
			}),
		);
		if (evidenceLane.payload !== undefined) {
			bundle.childEvidence = evidenceLane.payload;
		}
		if (evidenceLane.error) bundle.childEvidenceError = evidenceLane.error;

		// Fifth lane: the delegated tedi's OWN trace bundles (per-step usage,
		// rationale/artifact ids, bundleUri) — the tedi-side half of the chain.
		// Served via the same gateway's Home MCP surface.
		const tediTraceLane = await readInspectLane(() =>
			client.readDelegatedTediTraces({
				tediId: delegatedTediId,
				runId: childRunId,
				limit: options.limit ?? 10,
			}),
		);
		if (tediTraceLane.payload !== undefined) {
			bundle.tediTraceBundles = tediTraceLane.payload;
		}
		if (tediTraceLane.error) bundle.tediTraceBundlesError = tediTraceLane.error;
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
