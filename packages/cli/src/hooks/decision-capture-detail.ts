import { GetWorkInteractionResultSchema } from "@tedix/api-contract/schemas/work-interaction-queries";
import { type Binding, workTool } from "./decision-capture-calls";
import { REPLY_LIMIT } from "./decision-capture-redact";
import { UUID } from "./hook-identifiers";
import type { HookDeps } from "./hook-io";
import { type JsonObject, isObject } from "./hook-json";

/** The parts of an Interaction decision capture needs, projected locally. */
export interface InteractionDetail {
	requestId: string;
	version: number;
	state: "open" | "resolved" | "cancelled" | "expired";
	expiresAt: string | null;
	resolution: {
		body: string;
		complete: boolean;
		byType: string;
		byId: string;
		source: string | null;
		sessionId: string | null;
		/** The answer's `metadata.delivery`; "none" closes without delivery. */
		delivery: string | null;
	} | null;
	/** The request's newest tedi draft and its current delivery policy. */
	draft: {
		id: string;
		body: string;
		complete: boolean;
		drafterId: string;
		drafterName: string | null;
		delivery: "review" | "auto" | null;
	} | null;
}

/** Project only validated native Interaction fields needed by these hooks. */
function nativeDetail(
	value: unknown,
	requestId: string,
): InteractionDetail | undefined {
	const parsed = GetWorkInteractionResultSchema.safeParse(value);
	if (!parsed.success || parsed.data.request.id !== requestId) return undefined;
	const r = parsed.data;
	const x = r.responses.data.find((e) => e.resolvesRequest) ?? null;
	const d = r.latestDraft ?? null;
	const bounded = (v: unknown, n: number) =>
		typeof v === "string" ? v.slice(0, n) : null;
	return detailOf(
		{
			requestId: r.request.id,
			version: r.request.version,
			state: r.effectiveState,
			expiresAt: r.request.expiresAt,
			resolution: x
				? {
						body: bounded(x.body, REPLY_LIMIT),
						complete: x.body.length <= REPLY_LIMIT,
						byType: bounded(x.respondedByType, 50),
						byId: bounded(x.respondedById, 300),
						source: bounded(x.metadata?.source, 100),
						sessionId: bounded(x.metadata?.sessionId, 100),
						delivery: bounded(x.metadata?.delivery, 20),
					}
				: null,
			draft: d
				? {
						id: bounded(d.id, 100),
						body: bounded(d.body, REPLY_LIMIT),
						complete: d.body.length <= REPLY_LIMIT,
						drafterId: bounded(d.drafterId, 300),
						drafterName: bounded(d.drafterName, 100),
						delivery: d.delivery,
					}
				: null,
		},
		requestId,
	);
}

/** Validate a projected detail; anything unexpected is undefined. */
function detailOf(
	value: unknown,
	requestId: string,
): InteractionDetail | undefined {
	if (
		!isObject(value) ||
		value.requestId !== requestId ||
		!Number.isInteger(value.version) ||
		!["open", "resolved", "cancelled", "expired"].includes(value.state)
	)
		return undefined;
	const resolved = value.resolution;
	const resolution =
		isObject(resolved) &&
		typeof resolved.body === "string" &&
		typeof resolved.byType === "string" &&
		typeof resolved.byId === "string"
			? {
					body: resolved.body,
					complete: resolved.complete === true,
					byType: resolved.byType,
					byId: resolved.byId,
					source: typeof resolved.source === "string" ? resolved.source : null,
					sessionId:
						typeof resolved.sessionId === "string" ? resolved.sessionId : null,
					delivery:
						typeof resolved.delivery === "string" ? resolved.delivery : null,
				}
			: null;
	const drafted = value.draft;
	const draft =
		isObject(drafted) &&
		typeof drafted.id === "string" &&
		UUID.test(drafted.id) &&
		typeof drafted.body === "string" &&
		drafted.body.trim() &&
		typeof drafted.drafterId === "string" &&
		drafted.drafterId
			? {
					id: drafted.id,
					body: drafted.body,
					complete: drafted.complete === true,
					drafterId: drafted.drafterId,
					drafterName:
						typeof drafted.drafterName === "string" && drafted.drafterName
							? drafted.drafterName
							: null,
					delivery:
						drafted.delivery === "auto" || drafted.delivery === "review"
							? (drafted.delivery as "auto" | "review")
							: null,
				}
			: null;
	return {
		requestId,
		version: value.version,
		state: value.state,
		expiresAt: typeof value.expiresAt === "string" ? value.expiresAt : null,
		resolution,
		draft,
	};
}

/** One bounded Interaction read, or undefined on any failure. */
export async function interactionDetail(
	deps: HookDeps,
	binding: Binding,
	requestId: string,
	timeoutMs: number,
): Promise<InteractionDetail | undefined> {
	try {
		if (!UUID.test(requestId)) return undefined;
		return nativeDetail(
			await workTool(
				deps,
				binding,
				"get_work_interaction",
				{ requestId, responseLimit: 5 },
				timeoutMs,
			),
			requestId,
		);
	} catch {
		return undefined;
	}
}

/** True when a tedi's auto-delivered draft resolved the question. */
export function autoAnswered(detail: InteractionDetail): boolean {
	return (
		detail.state === "resolved" &&
		detail.resolution?.byType === "tedi" &&
		detail.resolution.source === "auto-reply"
	);
}

export function requestOf(result: JsonObject): { id: string; version: number } {
	const request = isObject(result.request) ? result.request : result;
	if (
		!UUID.test(String(request.id ?? "")) ||
		!Number.isInteger(request.version)
	)
		throw new Error("unexpected Interaction response");
	return request as { id: string; version: number };
}
