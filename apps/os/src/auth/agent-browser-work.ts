import * as z from "zod";
import { McpProxyError } from "../widgets/proxy";
import {
	agentBrowserFailure as failure,
	type agentBrowserClaims,
	matchesAgentBrowserGateway,
	readAgentBrowserGateway,
	readAgentBrowserRpcInput as readRpcInput,
	type AgentBrowserGateway,
} from "./agent-browser-gateway";

const statusPath = "/auth/session-broker/status";
const listPath = "/api/rpc/workItems/list";
const itemPath = "/api/rpc/workItems/getById";
const interactionPath = "/api/rpc/workInteractions/get";
const itemDocument = /^\/work\/(?:items|interactions)\/([^/]+)$/;
const uuid = z.uuid();
const listArgs = z.looseObject({ limit: z.number().optional() });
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
	const interaction = url.pathname === interactionPath;
	if (!status && !list && !item && !interaction)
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
		} else if (interaction) {
			// A request page reads one canonical request and its newest responses.
			const { workInteractionsContract } =
				await import("@tedix/api-contract/contracts/work-interactions");
			const procedure = workInteractionsContract.get["~orpc"];
			const validated = await procedure.inputSchemas![0]!["~standard"].validate(
				await readRpcInput(request, url),
			);
			if (validated.issues) throw new Error("Invalid request read");
			code = `async () => await work.get_work_interaction(${JSON.stringify(validated.value)})`;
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
		const result = await readAgentBrowserGateway(gateway, authorization, code);
		if (!result)
			return failure(403, "FORBIDDEN", "The agent could not read Work.");
		const { executionId } = result;
		const validated = await validateOutput(result.value);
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
