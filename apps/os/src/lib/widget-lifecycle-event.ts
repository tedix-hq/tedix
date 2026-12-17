import { WidgetLifecycleEventSchema } from "@tedix/api-contract/schemas/codemode-widget-analytics-schemas";
import type { z } from "zod";

export type WidgetLifecycleEvent = z.infer<typeof WidgetLifecycleEventSchema>;

export function buildWidgetLifecycleEvent(
	event: WidgetLifecycleEvent,
): WidgetLifecycleEvent {
	const {
		code,
		conversationId,
		durationMs,
		eventId,
		runId,
		traceId,
		...detail
	} = event;
	const fields = WidgetLifecycleEventSchema.shape;
	// Keep the event when a source cannot supply valid optional metadata.
	return {
		...detail,
		code: fields.code.safeParse(code).data,
		conversationId: fields.conversationId.safeParse(conversationId).data,
		durationMs:
			typeof durationMs === "number" && Number.isFinite(durationMs)
				? Math.min(300_000, Math.max(0, Math.round(durationMs)))
				: undefined,
		eventId: fields.eventId.safeParse(eventId).data,
		runId: fields.runId.safeParse(runId).data,
		traceId: fields.traceId.safeParse(traceId).data,
	};
}
