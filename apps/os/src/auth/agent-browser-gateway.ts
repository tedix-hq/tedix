import {
	serviceBindingFetch,
	type FetcherLike,
} from "@tedix/api-client/internal";
import { decodeTokenUnsafe } from "@tedix/auth/jwt";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import { readTextCapped } from "@tedix/worker-kit/capped-body";
import * as z from "zod";
import { mcpCall } from "../widgets/proxy";

export interface AgentBrowserGateway {
	service: FetcherLike;
	tenantSlug: string;
	organizationId: string;
}

export function agentBrowserClaims(authorization: string) {
	const token = /^Bearer ([A-Za-z0-9_.-]{1,8192})$/i.exec(authorization)?.[1];
	const claims = token ? decodeTokenUnsafe(token) : null;
	if (
		claims?.iss !== "tedix:token-exchange" ||
		typeof claims.sub !== "string" ||
		!claims.sub.startsWith("external-agent-session:")
	)
		return null;
	return {
		sub: claims.sub,
		audience: claims.aud,
		organizationId: claims.organizationId,
	};
}

// Classification only. Tenant binding here prevents a credential for another
// host from crossing the binding; MCP verifies the signature, live session and
// the grants for each operation. Browser cookies and trust headers stay in OS.
export function matchesAgentBrowserGateway(
	claims: ReturnType<typeof agentBrowserClaims>,
	gateway: AgentBrowserGateway,
) {
	return (
		claims?.audience ===
			buildSurfaceUrl("mcp", `${gateway.tenantSlug}-unified`, {
				path: "endpoint",
			}) && claims?.organizationId === gateway.organizationId
	);
}

export function callAgentBrowserGateway(
	gateway: AgentBrowserGateway,
	authorization: string,
	code: string,
) {
	const fetchGateway = serviceBindingFetch(gateway.service);
	return mcpCall(
		`${gateway.tenantSlug}-unified`,
		"tools/call",
		{ name: "code", arguments: { code } },
		{ Authorization: authorization },
		(input, init) => fetchGateway(input, { ...init, redirect: "manual" }),
	);
}

const uuid = z.uuid();
const rpcEnvelope = z.object({ json: z.unknown() }).strict();
const gatewayResult = z.object({
	isError: z.literal(false).optional(),
	structuredContent: z.object({
		partial: z.literal(false).optional(),
		executionId: uuid,
		result: z.unknown(),
	}),
});
const retainedResult = z.object({
	__tedix_result_handle: z.literal(true),
	handle: uuid,
	total: z
		.number()
		.int()
		.positive()
		.max(256 * 1024),
});
const retainedPage = z.object({
	handle: uuid,
	total: z.number().int().positive(),
	offset: z.number().int().nonnegative(),
	complete: z.boolean(),
	value: z.unknown().optional(),
	text: z.string().min(1).optional(),
	nextOffset: z.number().int().positive().optional(),
});

/** An oRPC-shaped refusal the OS client can show without a retry. */
export function agentBrowserFailure(
	status: number,
	code: string,
	message: string,
	data?: Record<string, unknown>,
) {
	return Response.json(
		{ json: { defined: true, code, message, data } },
		{ status, headers: { "Cache-Control": "private, no-store" } },
	);
}

/** The `json` input of an OS oRPC request, bounded to 8 KiB. */
export async function readAgentBrowserRpcInput(request: Request, url: URL) {
	const text =
		request.method === "GET"
			? url.searchParams.get("data")
			: await readTextCapped(request, 8192);
	if (text === null || text.length > 8192) throw new Error("Invalid RPC input");
	return rpcEnvelope.parse(JSON.parse(text)).json;
}

async function readRetainedResult(
	gateway: AgentBrowserGateway,
	authorization: string,
	executionId: string,
	value: unknown,
): Promise<unknown> {
	if (
		!value ||
		typeof value !== "object" ||
		!("__tedix_result_handle" in value)
	)
		return value;
	const { handle, total } = retainedResult.parse(value);
	// Only read an opaque handle issued for this request, under the same bearer.
	if (handle !== executionId) throw new Error("Unexpected result handle");
	const parts: string[] = [];
	let offset = 0;
	while (parts.length < 64) {
		const args = JSON.stringify({ handle, offset, limit: 12_000 });
		const raw = await callAgentBrowserGateway(
			gateway,
			authorization,
			`async () => await discover.read_result(${args})`,
		);
		const page = retainedPage.parse(
			gatewayResult.parse(raw).structuredContent.result,
		);
		if (
			page.handle !== handle ||
			page.total !== total ||
			page.offset !== offset
		)
			throw new Error("Unexpected result page");
		if (offset === 0 && page.complete && page.value !== undefined)
			return page.value;
		const end = offset + (page.text?.length ?? 0);
		if (!page.text || end > total) throw new Error("Invalid result page");
		parts.push(page.text);
		if (page.complete && end === total) return JSON.parse(parts.join(""));
		if (page.complete || page.nextOffset !== end || end === total)
			throw new Error("Incomplete result page");
		offset = end;
	}
	throw new Error("Result exceeds the browser page budget");
}

/**
 * Runs one read under the agent's own bearer and returns its whole result,
 * paging a retained result when needed. Null means the gateway refused it.
 */
export async function readAgentBrowserGateway(
	gateway: AgentBrowserGateway,
	authorization: string,
	code: string,
): Promise<{ executionId: string; value: unknown } | null> {
	const raw = await callAgentBrowserGateway(gateway, authorization, code);
	const result = gatewayResult.safeParse(raw);
	if (!result.success) return null;
	const { executionId, result: value } = result.data.structuredContent;
	return {
		executionId,
		value: await readRetainedResult(gateway, authorization, executionId, value),
	};
}
