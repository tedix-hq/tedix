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
const statusOutput = z.object({
	pagination: z.object({ limit: z.literal(1) }),
});

export function isAgentWorkDocument(url: URL): boolean {
	if (url.pathname === "/work" || url.pathname === "/work/") {
		// Only Planned → All work, which reads nothing but the Work Item list.
		const tabs = url.searchParams.getAll("tab");
		return (
			!url.searchParams.has("plan") &&
			!url.searchParams.has("type") &&
			(tabs.length === 0 || (tabs.length === 1 && tabs[0] === "planned"))
		);
	}
	const item = itemDocument.exec(url.pathname);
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

async function readRetainedWorkResult(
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
	if (handle !== executionId) throw new Error("Unexpected Work result handle");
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
			throw new Error("Unexpected Work result page");
		if (offset === 0 && page.complete && page.value !== undefined)
			return page.value;
		const end = offset + (page.text?.length ?? 0);
		if (!page.text || end > total) throw new Error("Invalid Work result page");
		parts.push(page.text);
		if (page.complete && end === total) return JSON.parse(parts.join(""));
		if (page.complete || page.nextOffset !== end || end === total)
			throw new Error("Incomplete Work result page");
		offset = end;
	}
	throw new Error("Work result exceeds the browser page budget");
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
			// Limit the amount of Work data retrieved for each browser page.
			code = `async () => await work.list_work_items(${JSON.stringify({
				...input,
				_fields: ["data", "pagination"],
				limit: Math.min(input.limit ?? 10, 10),
			})})`;
			validateOutput = procedure.outputSchemas![0]!["~standard"].validate;
		} else {
			// The Work RPC also accepts an internal closeout envelope. The
			// browser adapter only supports an exact, canonical Work Item ID.
			const input = z
				.strictObject({ id: uuid })
				.parse(await readRpcInput(request, url));
			code = `async () => await work.get_work_items_by_id(${JSON.stringify({
				...input,
				_fields: [
					"workItem",
					"project",
					"epics",
					"canComplete",
					"comments",
					"ownCommentIds",
					"evidence",
					"evidenceNextCursor",
				],
			})})`;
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
		const validated = await validateOutput(
			await readRetainedWorkResult(gateway, authorization, executionId, value),
		);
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
					user: { name: "External agent", email: "", agentSession: true },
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
