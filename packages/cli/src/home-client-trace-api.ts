import {
	callHomeTool,
	type HomeToolClient,
	resolveCodeResult,
} from "./home-client-tool";
import { HOME_RUN_SET_PAGE } from "./home-payload";
import {
	HOME_RUN_EVENTS_PAGE,
	HOME_RUN_EVENTS_START,
	type HomeRunEventsPage,
	parseHomeRunEventsPage,
} from "./home-run-events";

export interface ListKernelTraceBundlesInput {
	harnessVersionId?: string;
	limit?: number;
	runId?: string;
}

export interface ReadChildRunEvidenceInput {
	artifactLimit?: number;
	childRunId: string;
	delegatedTediId: string;
	limit?: number;
}

export interface ReadChildRunTreeInput {
	conversationId: string;
	limit?: number;
}

export interface ReadHomeRunEventsInput {
	childRunId?: string;
	delegatedTediId?: string;
	homeRunId: string;
	/** Array-index resume cursor as a string. Omit or "0" reads from the start. */
	offset?: string;
	/** Long-poll hint in milliseconds. The server returns sooner when new events arrive. */
	waitMs?: number;
	/** Maximum events in one page. Bounded so the gateway does not truncate the result. */
	limit?: number;
}

export async function readDelegatedTediTraces(
	this: HomeToolClient,
	input: {
		tediId: string;
		runId?: string;
		limit?: number;
	},
): Promise<unknown> {
	return callHomeTool.call(
		this,
		"read_delegated_tedi_traces",
		{
			tediId: input.tediId,
			...(input.runId ? { runId: input.runId } : {}),
			...(input.limit ? { limit: input.limit } : {}),
		},
		{ retryable: true },
	);
}

export async function listKernelTraceBundles(
	this: HomeToolClient,
	input: ListKernelTraceBundlesInput,
): Promise<unknown> {
	return callHomeTool.call(
		this,
		"list_kernel_trace_bundles",
		{
			...(input.harnessVersionId
				? { harnessVersionId: input.harnessVersionId }
				: {}),
			...(input.limit ? { limit: input.limit } : {}),
			...(input.runId ? { runId: input.runId } : {}),
		},
		{ retryable: true },
	);
}

export async function readHomeTrace(
	this: HomeToolClient,
	homeRunId: string,
): Promise<unknown> {
	return callHomeTool.call(
		this,
		"read_home_trace",
		{ runId: homeRunId },
		{ retryable: true },
	);
}

export async function readChildRunEvidence(
	this: HomeToolClient,
	input: ReadChildRunEvidenceInput,
): Promise<unknown> {
	return callHomeTool.call(
		this,
		"read_child_run_evidence",
		{
			childRunId: input.childRunId,
			delegatedTediId: input.delegatedTediId,
			...(input.artifactLimit ? { artifactLimit: input.artifactLimit } : {}),
			...(input.limit ? { limit: input.limit } : {}),
		},
		{ retryable: true },
	);
}

/**
 * Read the conversation's delegated child-run tree, projected to the node
 * fields the CLI renders (a child's preview is the delegated tedi's whole
 * answer, so unprojected nodes overrun the gateway budget together). Returns
 * the unwrapped `{ tree }` payload rather than the gateway envelope, halving
 * the page while the gateway still truncates it.
 */
export async function readChildRunTree(
	this: HomeToolClient,
	input: ReadChildRunTreeInput,
): Promise<unknown> {
	let limit = input.limit ? Math.max(1, input.limit) : undefined;
	while (true) {
		const args = {
			conversationId: input.conversationId,
			...(limit ? { limit } : {}),
		};
		const payload = await callHomeTool.call(
			this,
			"read_child_run_tree",
			{ ...args, view: "compact" },
			{ retryable: true },
		);
		const normalized = await resolveCodeResult.call(this, payload);
		if (!normalized.truncated) return normalized.value;
		if (limit !== undefined && limit <= 1) {
			throw new Error(
				`Home child-run tree is too large for the Code Mode gateway to return${
					normalized.truncationHint ? `: ${normalized.truncationHint}` : "."
				}`,
			);
		}
		limit = Math.max(1, Math.floor((limit ?? HOME_RUN_SET_PAGE) / 2));
	}
}

export async function readHomeRunEvents(
	this: HomeToolClient,
	input: ReadHomeRunEventsInput,
	signal?: AbortSignal,
): Promise<HomeRunEventsPage> {
	const offset = input.offset ?? HOME_RUN_EVENTS_START;
	const start = Number(offset);
	if (!/^[0-9]+$/.test(offset) || !Number.isSafeInteger(start)) {
		throw new Error(
			"Home event offset must be a non-negative safe integer in decimal digits",
		);
	}
	// Home events carry full payloads — a delegation work order or a final
	// report is kilobytes on its own — and the Code Mode gateway replaces any
	// result over its token budget with a preview string. An unpaged read of a
	// real run is therefore truncated by default, which is why this used to
	// return nothing at all. Ask for a bounded slice, and halve it whenever the
	// gateway still says the answer did not fit.
	let limit = Math.max(1, input.limit ?? HOME_RUN_EVENTS_PAGE);
	let lastHint: string | undefined;
	while (true) {
		const payload = await callHomeTool.call(
			this,
			"read_home_run_events",
			{
				runId: input.homeRunId,
				offset: start,
				limit,
				...(typeof input.waitMs === "number" ? { waitMs: input.waitMs } : {}),
				...(input.childRunId ? { childRunId: input.childRunId } : {}),
				...(input.delegatedTediId
					? { delegatedTediId: input.delegatedTediId }
					: {}),
			},
			{ retryable: true, signal },
		);
		// `callHomeTool` runs the read as Code Mode, so `payload` is the gateway
		// envelope `{ executionId, result, logs }`; the page lives under `result`.
		const normalized = await resolveCodeResult.call(this, payload);
		if (!normalized.truncated) {
			return parseHomeRunEventsPage(normalized.value, offset);
		}
		lastHint = normalized.truncationHint;
		if (limit <= 1) {
			// One event that does not fit cannot be paged around. Fail loudly:
			// swallowing this is what turned `tedix tail` into silence.
			throw new Error(
				`Home run event at offset ${start} is too large for the Code Mode gateway to return${
					lastHint ? `: ${lastHint}` : "."
				}`,
			);
		}
		limit = Math.max(1, Math.floor(limit / 2));
	}
}
