import type { TediRuntimeEventRow } from "@tedix/db/queries/kernel-runtime-events/tedi-reads";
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
};

/** Event rows are newest-first. Never borrow an older answer when the final is empty. */
export function latestFinalAssistantContent(
	rows: TediRuntimeEventRow[],
): string | null {
	const final = rows.find(
		(row) =>
			row.kind === "message.completed" &&
			(nonNullRecord(row.payload)?.role === undefined ||
				nonNullRecord(row.payload)?.role === "assistant"),
	);
	const content = nonNullRecord(final?.payload)?.content;
	return typeof content === "string" ? content.trim() : null;
}

/** Promote the newest non-empty completed assistant message and the bounded MCP UI projection. */
export function childRunFinalAssistantResultFromEvents(
	rows: TediRuntimeEventRow[],
): ChildRunFinalAssistantResult {
	const widgets = delegatedWidgetProjectionFromEvents(rows);
	// Rows are newest-first. An empty completion is not a displayable answer.
	for (const row of rows) {
		if (row.kind !== "message.completed") continue;
		const payload = nonNullRecord(row.payload);
		if (payload?.role !== undefined && payload.role !== "assistant") continue;
		const content =
			typeof payload?.content === "string" ? payload.content.trim() : "";
		if (content) {
			return {
				content: content.slice(0, FINAL_ASSISTANT_MESSAGE_CHAR_CAP),
				widgets,
			};
		}
	}
	return { content: null, widgets };
}
