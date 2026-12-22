import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { DEFAULT_SESSION_KEY } from "@tedix/tedi-session/session-harness";
import type { RuntimeRequestHost } from "./runtime-request-host";

export async function manageFanoutSlots(
	host: { ctx: Pick<RuntimeRequestHost["ctx"], "storage"> },
	request: Request,
	url: URL,
	adminAuthorized: () => Promise<boolean>,
): Promise<Response> {
	if (request.method !== "GET") {
		return new Response("Method Not Allowed", { status: 405 });
	}
	if (!(await adminAuthorized())) {
		return new Response(JSON.stringify({ ok: false, error: "Forbidden" }), {
			status: 403,
			headers: { "Content-Type": "application/json" },
		});
	}
	const parentRunId = url.searchParams.get("parent_run_id") ?? "";
	const limitParam = Number(url.searchParams.get("limit") ?? "20");
	const limit = Number.isFinite(limitParam)
		? Math.min(Math.max(Math.trunc(limitParam), 1), 50)
		: 20;
	const pageSize = 100;
	const parentSlotPrefix = `${parentRunId}:fanout:`;
	try {
		const slots: Array<{
			id: string;
			childRunId: string;
			ownerTediId: string;
			ownerSlug: string | null;
			ownerLabel: string;
			objective: string;
			status: string;
			dispatchedAt: string | null;
		}> = [];
		let startAfter: string | undefined;
		for (;;) {
			const page = await host.ctx.storage.list<Record<string, unknown>>({
				prefix: "fanoutslot:",
				startAfter,
				limit: pageSize,
			});
			for (const [key, record] of page) {
				if (slots.length === limit)
					return Response.json({ ok: true, slots, truncated: true });
				startAfter = key;
				if (typeof record !== "object" || record === null) continue;
				// Storage keys contain the child ID. The record ID carries the parent.
				if (
					parentRunId &&
					(typeof record.id !== "string" ||
						!record.id.startsWith(parentSlotPrefix))
				)
					continue;
				slots.push({
					id: String(record.id ?? ""),
					childRunId: String(record.childRunId ?? ""),
					ownerTediId: String(record.ownerTediId ?? ""),
					ownerSlug:
						typeof record.ownerSlug === "string" ? record.ownerSlug : null,
					ownerLabel: String(record.ownerLabel ?? ""),
					objective: String(record.objective ?? ""),
					status: String(record.status ?? "queued"),
					dispatchedAt:
						typeof record.dispatchedAt === "string"
							? record.dispatchedAt
							: null,
				});
			}
			if (page.size < pageSize)
				return Response.json({ ok: true, slots, truncated: false });
		}
	} catch (e) {
		console.warn("[isolate.fanout-slots] storage list failed", {
			exception: exceptionTopology(e),
		});
		return Response.json({ ok: true, slots: [], error: "storage_error" });
	}
}

export async function dispatchFanoutBatch(
	host: Pick<
		RuntimeRequestHost,
		| "ensureIdentity"
		| "state"
		| "identityValue"
		| "dispatchIndependentWorkItem"
		| "liveWorkItemSlots"
	>,
	request: Request,
	hints: ReturnType<RuntimeRequestHost["hintsFromHeaders"]>,
	adminAuthorized: () => Promise<boolean>,
): Promise<Response> {
	if (request.method !== "POST") {
		return new Response("Method Not Allowed", { status: 405 });
	}
	if (!(await adminAuthorized())) {
		return new Response(
			JSON.stringify({ error: "Forbidden", message: "Admin endpoint" }),
			{ status: 403, headers: { "Content-Type": "application/json" } },
		);
	}
	const body: unknown = await request.json().catch(() => null);
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
	}
	const batchPayload = body as {
		parent_run_id?: string;
		items?: Array<{
			client_request_id?: string;
			text?: string;
			independent?: boolean;
			objective?: string;
		}>;
	};
	await host.ensureIdentity(hints);
	const parentRunId = (batchPayload.parent_run_id ?? "").trim();
	const parentConversationId = buildTediConversationId({
		tediRef:
			host.state.slug || host.identityValue(host.state.tediId) || "unknown",
		sessionKey: DEFAULT_SESSION_KEY,
	});
	const items = batchPayload.items ?? [];
	if (!Array.isArray(items) || items.length === 0) {
		return Response.json(
			{ ok: false, error: "items array is required and must be non-empty" },
			{ status: 400 },
		);
	}
	const results: Array<{
		client_request_id: string;
		dispatched: boolean;
		childRunId?: string;
		sessionKey?: string;
		fallback?: boolean;
	}> = [];
	for (const item of items) {
		const clientRequestId = (item.client_request_id ?? "").trim();
		const userText = (item.text ?? "").trim();
		if (!clientRequestId || !userText) {
			results.push({
				client_request_id: clientRequestId || "(missing)",
				dispatched: false,
				fallback: true,
			});
			continue;
		}
		const fanoutResult = await host.dispatchIndependentWorkItem({
			clientRequestId,
			userText,
			parentRunId: parentRunId || `fanout-parent:${clientRequestId}`,
			parentConversationId,
			// Default to independent unless the caller explicitly says otherwise.
			independent: item.independent !== false,
			objective: item.objective,
		});
		results.push({
			client_request_id: clientRequestId,
			dispatched: fanoutResult.dispatched,
			childRunId: fanoutResult.childRunId,
			sessionKey: fanoutResult.sessionKey,
			fallback: !fanoutResult.dispatched,
		});
	}
	return Response.json({
		ok: true,
		fanout_enabled: true,
		results,
		live_slots: host.liveWorkItemSlots.size,
	});
}
