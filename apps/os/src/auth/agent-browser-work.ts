import { readTextCapped } from "@tedix/worker-kit/capped-body";
import * as z from "zod";
import { McpProxyError } from "../widgets/proxy";
import {
	agentBrowserClaims,
	callAgentBrowserGateway,
	matchesAgentBrowserGateway,
	type AgentBrowserGateway,
} from "./agent-browser-gateway";

const statusPath = "/auth/session-broker/status";
const listPath = "/api/rpc/workItems/list";
const itemPath = "/api/rpc/workItems/getById";
const itemDocument = /^\/work\/items\/([^/]+)$/;
const uuid = z.uuid();
const rpcEnvelope = z.object({ json: z.unknown() }).strict();
const listArgs = z.looseObject({ limit: z.number().optional() });
const gatewayResult = z.object({
	isError: z.literal(false).optional(),
	structuredContent: z.object({
		partial: z.literal(false).optional(),
		executionId: uuid,
		result: z.unknown(),
	}),
});
const statusOutput = z.object({
	pagination: z.object({ limit: z.literal(1) }),
});

export function isAgentWorkDocument(path: string): boolean {
	if (path === "/work" || path === "/work/") return true;
	const item = itemDocument.exec(path);
	return item !== null && uuid.safeParse(item[1]).success;
}

function failure(status: number, code: string, message: string) {
	return Response.json(
		{ json: { defined: true, code, message } },
		{ status, headers: { "Cache-Control": "private, no-store" } },
	);
}

async function readRpcInput(request: Request, url: URL) {
	const text =
		request.method === "GET"
			? url.searchParams.get("data")
			: await readTextCapped(request, 8192);
	if (text === null || text.length > 8192) throw new Error("Invalid RPC input");
	return rpcEnvelope.parse(JSON.parse(text)).json;
}

export async function handleAgentBrowserWork(
	request: Request,
	url: URL,
	authorization: string,
	claims: NonNullable<ReturnType<typeof agentBrowserClaims>>,
	gateway?: AgentBrowserGateway,
	document = false,
): Promise<Response> {
	const status = document || url.pathname === statusPath;
	const list = url.pathname === listPath;
	const item = url.pathname === itemPath;
	if (!status && !list && !item)
		return failure(403, "FORBIDDEN", "This agent browser path is not allowed.");
	if (!gateway || !matchesAgentBrowserGateway(claims, gateway))
		return failure(
			401,
			"UNAUTHORIZED",
			"Agent session does not match this host.",
		);
	if (
		request.method !== "GET" &&
		!(document && request.method === "HEAD") &&
		(status || request.method !== "POST")
	)
		return failure(405, "METHOD_NOT_SUPPORTED", "Expected a Work read.");

	let code: string;
	let validateOutput: (
		input: unknown,
	) => ReturnType<z.ZodType["~standard"]["validate"]>;
	const { workItemsContract } =
		await import("@tedix/api-contract/contracts/work-items");
	try {
		if (status) {
			code = `async () => await work.list_work_items({ limit: 1, _fields: ["pagination.limit"] })`;
			validateOutput = statusOutput["~standard"].validate;
		} else if (list) {
			const procedure = workItemsContract.list["~orpc"];
			const validated = await procedure.inputSchemas![0]!["~standard"].validate(
				await readRpcInput(request, url),
			);
			if (validated.issues) throw new Error("Invalid Work list");
			const input = listArgs.parse(validated.value ?? {});
			// Keep each browser page inside the Code Mode result budget.
			code = `async () => await work.list_work_items(${JSON.stringify({
				...input,
				limit: Math.min(input.limit ?? 10, 10),
			})})`;
			validateOutput = procedure.outputSchemas![0]!["~standard"].validate;
		} else {
			// The Work RPC also accepts an internal closeout envelope. The
			// browser adapter only supports an exact, canonical Work Item ID.
			const input = z
				.strictObject({ id: uuid })
				.parse(await readRpcInput(request, url));
			code = `async () => await work.get_work_items_by_id(${JSON.stringify(input)})`;
			validateOutput =
				workItemsContract.getById["~orpc"].outputSchemas![0]!["~standard"]
					.validate;
		}
	} catch {
		return failure(400, "BAD_REQUEST", "Invalid Work read.");
	}

	try {
		const raw = await callAgentBrowserGateway(gateway, authorization, code);
		const result = gatewayResult.safeParse(raw);
		if (!result.success)
			return failure(403, "FORBIDDEN", "The agent could not read Work.");
		const { executionId, result: value } = result.data.structuredContent;
		const validated = await validateOutput(value);
		if (validated.issues)
			return failure(
				503,
				"SERVICE_UNAVAILABLE",
				"The gateway returned an incomplete Work result.",
			);
		const headers = {
			"Cache-Control": "private, no-store",
			"X-Tedix-Gateway-Execution-Id": executionId,
		};
		if (document) return new Response(null, { status: 204, headers });
		if (status)
			return Response.json(
				{
					authenticated: true,
					subject: claims.sub,
					expiresAt: null,
					user: { name: "External agent", email: "" },
				},
				{ headers },
			);
		return Response.json({ json: validated.value }, { headers });
	} catch (error) {
		if (error instanceof McpProxyError && error.status === 401)
			return failure(401, "UNAUTHORIZED", "Agent access refused or expired.");
		if (error instanceof McpProxyError && error.status === 403)
			return failure(403, "FORBIDDEN", "The agent could not read Work.");
		return failure(
			503,
			"SERVICE_UNAVAILABLE",
			"Work is temporarily unavailable.",
		);
	}
}
