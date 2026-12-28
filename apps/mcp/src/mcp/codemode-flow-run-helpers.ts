import {
	FlowWatchInputSchema,
	WATCH_CHECK_CALLABLES,
	normalizeFlowWatchInput,
} from "@tedix/api-contract/schemas/flow-watch";
import { asRecord } from "@tedix/api-contract/utils/is-record";

export function workspaceContextFrom(value: unknown) {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > 32) {
		throw new Error(
			"flow.run workspaceContext must be an array of at most 32 references",
		);
	}
	return value.map((raw, index) => {
		const ref = asRecord(raw);
		const kind = ref?.kind;
		const uri = typeof ref?.uri === "string" ? ref.uri.trim() : "";
		if (
			!ref ||
			!(
				["file", "resource", "output", "link", "structured"] as unknown[]
			).includes(kind) ||
			!uri ||
			uri.length > 2_000
		) {
			throw new Error(`flow.run workspaceContext[${index}] is invalid`);
		}
		return {
			kind,
			uri,
			...(typeof ref.revision === "string" && ref.revision.trim()
				? { revision: ref.revision.trim().slice(0, 300) }
				: {}),
			...(typeof ref.label === "string" && ref.label.trim()
				? { label: ref.label.trim().slice(0, 200) }
				: {}),
		};
	});
}

export function requireRunId(
	verb: "flow.status" | "flow.inspect" | "flow.cancel",
	input: Record<string, unknown>,
): string {
	const runId = typeof input.runId === "string" ? input.runId : "";
	if (!runId) throw new Error(`${verb} requires \`runId\``);
	return runId;
}

export function parseWatchInput(watchInput: Record<string, unknown>) {
	const callable = asRecord(watchInput.check)?.callable;
	if (!(WATCH_CHECK_CALLABLES as readonly unknown[]).includes(callable))
		throw new Error(
			`flow.watch cannot run ${JSON.stringify(callable ?? null)}: the supported checks are ${WATCH_CHECK_CALLABLES.map((name) => `${name} (args { workItemId })`).join(", ")}`,
		);
	const parsed = FlowWatchInputSchema.safeParse(watchInput);
	if (!parsed.success)
		throw new Error(
			`flow.watch input invalid: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ")}`,
		);
	// Check the server's caps before starting the watch, then send the parsed input.
	normalizeFlowWatchInput(parsed.data, new Date());
	return parsed.data;
}

export function formatRunStatus(row: Record<string, unknown> | null) {
	// Keep the run's result under output so it can't replace fields on the envelope.
	return {
		status:
			typeof row?.status === "string"
				? row.status
				: typeof row?.state === "string"
					? row.state
					: null,
		skillId: typeof row?.skillId === "string" ? row.skillId : null,
		skillRevision:
			typeof row?.skillRevision === "number" ? row.skillRevision : null,
		workItemId: typeof row?.workItemId === "string" ? row.workItemId : null,
		output: row ? (row.result ?? row.output ?? null) : null,
		error: row ? (row.error ?? null) : null,
		durationMs:
			typeof row?.durationMs === "number"
				? row.durationMs
				: typeof row?.elapsedMs === "number"
					? row.elapsedMs
					: null,
	};
}
