import {
	AGENT_BROWSER_CHAT_TOOLS,
	AgentBrowserChatDeleteInputSchema,
	AgentBrowserChatDeleteResultSchema,
	AgentBrowserChatReadInputSchema,
	AgentBrowserChatReadResultSchema,
	AgentBrowserChatSendInputSchema,
	AgentBrowserChatTurnSchema,
} from "@tedix/api-contract/schemas/agent-browser-chat";
import { readTextCapped } from "@tedix/worker-kit/capped-body";
import * as z from "zod";
import { McpProxyError } from "../widgets/proxy";
import {
	agentBrowserClaims,
	callAgentBrowserGateway,
	matchesAgentBrowserGateway,
	type AgentBrowserGateway,
} from "./agent-browser-gateway";

const resultEnvelope = z.object({
	isError: z.literal(false).optional(),
	structuredContent: z.object({
		partial: z.literal(false).optional(),
		executionId: z.uuid(),
		result: z.unknown(),
	}),
});

const read = {
	tool: AGENT_BROWSER_CHAT_TOOLS.read.name,
	input: AgentBrowserChatReadInputSchema,
	output: AgentBrowserChatReadResultSchema,
};

const operations = {
	GET: read,
	POST: {
		tool: AGENT_BROWSER_CHAT_TOOLS.send.name,
		input: AgentBrowserChatSendInputSchema,
		output: AgentBrowserChatTurnSchema,
	},
	DELETE: {
		tool: AGENT_BROWSER_CHAT_TOOLS.delete.name,
		input: AgentBrowserChatDeleteInputSchema,
		output: AgentBrowserChatDeleteResultSchema,
	},
} as const;

export async function handleAgentBrowserChat(
	request: Request,
	authorization: string,
	gateway: AgentBrowserGateway | undefined,
	mode?: "document" | "session",
): Promise<Response> {
	const claims = agentBrowserClaims(authorization);
	if (!gateway || !claims || !matchesAgentBrowserGateway(claims, gateway))
		return new Response("Agent session does not match this host.", {
			status: 401,
		});
	const operation = mode
		? read
		: operations[request.method as keyof typeof operations];
	if (!operation) return new Response("Method not allowed.", { status: 405 });
	let input: unknown;
	try {
		if (mode) {
			input = operation.input.parse({});
		} else if (request.method === "GET") {
			input = operation.input.parse(
				Object.fromEntries(new URL(request.url).searchParams),
			);
		} else {
			const text = await readTextCapped(request, 8192);
			input = operation.input.parse(text === null ? null : JSON.parse(text));
		}
	} catch {
		return new Response("Invalid test Chat request.", { status: 400 });
	}
	try {
		const raw = await callAgentBrowserGateway(
			gateway,
			authorization,
			`async () => await home.${operation.tool}(${JSON.stringify(input)})`,
		);
		const envelope = resultEnvelope.safeParse(raw);
		if (!envelope.success)
			return new Response("The agent could not access this test chat.", {
				status: 403,
			});
		const { result, executionId } = envelope.data.structuredContent;
		const output = operation.output.safeParse(result);
		if (!output.success)
			return new Response("Incomplete test Chat result.", { status: 503 });
		const headers = { "X-Tedix-Gateway-Execution-Id": executionId };
		if (mode === "document")
			return new Response(null, { status: 204, headers });
		if (mode === "session")
			return Response.json(
				{
					authenticated: true,
					subject: claims.sub,
					expiresAt: null,
					user: { name: "External agent", email: "", agentSession: true },
				},
				{ headers },
			);
		return Response.json(output.data, { headers });
	} catch (error) {
		const status =
			error instanceof McpProxyError && [401, 403].includes(error.status)
				? error.status
				: 503;
		return new Response("The test Chat request could not be completed.", {
			status,
		});
	}
}
