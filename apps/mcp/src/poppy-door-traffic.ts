import {
	PoppyDoorRequestSchema,
	type PoppyDoorRequest,
} from "@tedix/api-contract/schemas/audit";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { getApiClient } from "./lib/api-client";
import type { ResolvedApp } from "./resolution-types";

/** Inspect only bounded envelopes; never retain their content in the traffic row. */
export async function envelope(
	body: Request | Response,
): Promise<Record<string, unknown> | null> {
	const reader = body.body?.getReader();
	if (!reader) return null;
	const decoder = new TextDecoder();
	const eventBoundary = body.headers
		.get("content-type")
		?.includes("text/event-stream")
		? /\r?\n\r?\n/g
		: null;
	let text = "";
	let size = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > 4 * 1024 * 1024) return null;
			text += decoder.decode(value, { stream: true });
			if (!eventBoundary) continue;
			let eventStart = 0;
			for (
				let match = eventBoundary.exec(text);
				match;
				match = eventBoundary.exec(text)
			) {
				const data = text
					.slice(eventStart, match.index)
					.split(/\r?\n/)
					.filter((line) => line.startsWith("data:"))
					.map((line) => line.slice(5).trimStart())
					.join("\n");
				eventStart = eventBoundary.lastIndex;
				if (!data) continue;
				let parsed: unknown;
				try {
					parsed = JSON.parse(data);
				} catch {
					continue;
				}
				if (isRecord(parsed) && ("result" in parsed || "error" in parsed))
					return parsed;
			}
			text = text.slice(eventStart);
			// Recheck only the suffix where a split CRLF separator could start.
			eventBoundary.lastIndex = Math.max(0, text.length - 3);
		}
		if (eventBoundary) return null;
		const parsed: unknown = JSON.parse(text + decoder.decode());
		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	} finally {
		// A tee's cancellation waits for its other branch; never hold up the caller.
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

export interface PoppyDoorTraffic {
	identify(clientId: string): void;
	record(response: Response): Promise<void>;
}

export function startPoppyDoorRequest(input: {
	request: Request;
	resolvedApp: ResolvedApp;
	env: CloudflareEnv;
}): PoppyDoorTraffic {
	const { request, resolvedApp, env } = input;
	const time = new Date().toISOString();
	const path = new URL(request.url).pathname;
	const mcp = path === "/mcp";
	// Normalize conversation paths without retaining their identifiers or query.
	const route = path.match(
		/^\/mcp\/(poppy\/(?:tasks|feedback|conversations))(?:\/[^/]+\/(events|messages|handoff(?:\/cancel)?|close))?$/,
	);
	const interfaceMethod = route
		? `${route[1]}${route[2] ? `/${route[2]}` : ""}`
		: "unknown";
	const operation =
		mcp && request.method === "POST"
			? envelope(request.clone())
			: Promise.resolve(null);
	let client_id = "unidentified";
	return {
		identify(clientId) {
			client_id = clientId;
		},
		async record(response) {
			// GET may be an indefinite event stream. Its HTTP result is the outcome.
			const reply =
				!mcp || request.method === "POST"
					? envelope(response.clone())
					: Promise.resolve(null);
			try {
				const [call, result] = await Promise.all([operation, reply]);
				const parsedMethod = PoppyDoorRequestSchema.shape.method.safeParse(
					mcp
						? (call?.method ??
								request.headers.get("Mcp-Method") ??
								request.method)
						: interfaceMethod,
				);
				const method = parsedMethod.success ? parsedMethod.data : "unknown";
				const requestedTool = isRecord(call?.params)
					? call.params.name
					: request.headers.get("Mcp-Name");
				const tool =
					method === "tools/call"
						? (resolvedApp.tools.find((row) => row.toolId === requestedTool)
								?.toolId ??
							(requestedTool === "list_skills" || requestedTool === "read_skill"
								? requestedTool
								: null))
						: null;
				const parsedRefusal = PoppyDoorRequestSchema.shape.refused.safeParse(
					result?.error,
				);
				const refused =
					response.status === 429
						? "rate_limited"
						: parsedRefusal.success
							? parsedRefusal.data
							: [401, 403].includes(response.status)
								? "access_denied"
								: null;
				const outcome: PoppyDoorRequest["outcome"] = refused
					? "refused"
					: !response.ok ||
						  result?.error ||
						  (isRecord(result?.result) && result.result.isError === true)
						? "error"
						: response.status === 202
							? "accepted"
							: !mcp ||
								  request.method !== "POST" ||
								  response.status === 204 ||
								  (result && "result" in result)
								? "success"
								: "unknown";
				await getApiClient({
					serviceFetch: env.API_SERVICE,
					orgId: resolvedApp.app.organizationId,
				}).audit.recordPoppyDoorRequest({
					appId: resolvedApp.app.id,
					time,
					client_id,
					method,
					tool,
					refused,
					outcome,
					httpStatus: response.status,
				});
			} catch {
				console.error(
					JSON.stringify({ event: "poppy_door_traffic_write_failed" }),
				);
			}
		},
	};
}
