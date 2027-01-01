import {
	type OwnKeyFallback,
	ownKeyFallbackOfRetry,
} from "@tedix/api-contract/schemas/model-fallback";
import type { TediRuntimeEventRow } from "@tedix/db/queries/kernel-runtime-events/tedi-reads";
import {
	childAssistantTextProjection,
	childBillingReads,
	type ProjectAssistantText,
} from "./child-run-event-result";
import {
	type DelegatedWidgetProjection,
	delegatedWidgetProjectionFromEvents,
} from "./child-run-widget-projection";
import { nonNullRecord } from "./runtime-shared";

/** Char cap for the promoted final assistant message (well under the 24k transcript budget). */
export const FINAL_ASSISTANT_MESSAGE_CHAR_CAP = 8_192;

export type ChildRunFinalAssistantResult = {
	content: string | null;
	widgets: DelegatedWidgetProjection[];
	/** Set when the run moved from the organization's own key to Tedix credits. */
	ownKeyFallback?: OwnKeyFallback;
};

/** The newest move from an own key to Tedix credits among these events. */
export function ownKeyFallbackFromEvents(
	rows: ReadonlyArray<Pick<TediRuntimeEventRow, "kind" | "payload">>,
): OwnKeyFallback | null {
	for (const row of rows) {
		const moved =
			row.kind === "step.retry" ? ownKeyFallbackOfRetry(row.payload) : null;
		if (moved) return moved;
	}
	return null;
}

/** Event rows are newest-first. Never borrow an older answer when the final is empty. */
export function latestFinalAssistantContent(
	rows: TediRuntimeEventRow[],
	project?: ProjectAssistantText,
): string | null {
	const final = rows.find(
		(row) =>
			row.kind === "message.completed" &&
			(nonNullRecord(row.payload)?.role === undefined ||
				nonNullRecord(row.payload)?.role === "assistant"),
	);
	const content = nonNullRecord(final?.payload)?.content;
	if (!final || typeof content !== "string") return null;
	return project ? project(final, content.trim()) : content.trim();
}

/** Promote the newest non-empty completed assistant message and the bounded MCP UI projection. */
export function childRunFinalAssistantResultFromEvents(
	rows: TediRuntimeEventRow[],
): ChildRunFinalAssistantResult {
	const widgets = delegatedWidgetProjectionFromEvents(
		rows.filter((row) => !childBillingReads(row).length),
	);
	const project = childAssistantTextProjection(rows);
	// Rows are newest-first. An empty completion is not a displayable answer.
	for (const row of rows) {
		if (row.kind !== "message.completed") continue;
		const payload = nonNullRecord(row.payload);
		if (payload?.role !== undefined && payload.role !== "assistant") continue;
		const content =
			typeof payload?.content === "string" ? payload.content.trim() : "";
		if (content) {
			return {
				content: project(row, content).slice(
					0,
					FINAL_ASSISTANT_MESSAGE_CHAR_CAP,
				),
				widgets,
			};
		}
	}
	return { content: null, widgets };
}
