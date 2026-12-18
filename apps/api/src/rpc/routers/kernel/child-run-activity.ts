import type { TediRuntimeEventRow } from "@tedix/db/queries/kernel-runtime-events/tedi-reads";
import { nonNullRecord } from "./runtime-shared";

/**
 * Label the newest meaningful child event, or return null if none qualifies.
 * Tedix OS turns the tool name in `calling <name>` into a verb; the CLI panel
 * prints labels verbatim.
 */
export function latestActivityLabelFromEvents(
	rows: TediRuntimeEventRow[],
): string | null {
	for (const row of rows) {
		if (
			row.kind === "tool.started" ||
			row.kind === "tool.completed" ||
			row.kind === "tool.failed"
		) {
			const payload = nonNullRecord(row.payload);
			const name = typeof payload?.name === "string" ? payload.name : null;
			if (name) {
				// Truncate long MCP-namespaced tool names to keep the panel tight.
				const label = name.length > 36 ? `${name.slice(0, 35)}…` : name;
				return `calling ${label}`;
			}
		}
		// Progress can arrive before the first delta, while the model is writing.
		if (row.kind === "message.progress" || row.kind === "message.delta") {
			return "Writing the answer";
		}
		if (row.kind === "step.completed") {
			const payload = nonNullRecord(row.payload);
			const toolNames = Array.isArray(payload?.toolNames)
				? (payload.toolNames as unknown[]).filter(
						(n): n is string => typeof n === "string",
					)
				: [];
			const lastName = toolNames.at(-1);
			if (lastName) {
				const label =
					lastName.length > 36 ? `${lastName.slice(0, 35)}…` : lastName;
				return `calling ${label}`;
			}
		}
		if (row.kind === "message.received") {
			return "Reading the request";
		}
		if (row.kind === "context.injected" || row.kind === "run.started") {
			return "Getting ready";
		}
		if (row.kind === "subagent.started") {
			return "Asking a helper";
		}
		if (row.kind === "artifact.created") {
			const payload = nonNullRecord(row.payload);
			const artifactRecord = nonNullRecord(payload?.artifact);
			const artifactLabel =
				typeof artifactRecord?.name === "string" && artifactRecord.name.trim()
					? artifactRecord.name.trim()
					: null;
			if (artifactLabel) {
				const truncated =
					artifactLabel.length > 35
						? `${artifactLabel.slice(0, 35)}…`
						: artifactLabel;
				return `Writing ${truncated}`;
			}
			return "Saving a file";
		}
		if (row.kind === "message.completed") {
			return "Wrapping up";
		}
	}
	return null;
}
