import { implement, ORPCError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { RequestLimitHandlerPlugin } from "@orpc/server/plugins";
import { auditContract } from "@tedix/api-contract/contracts/audit";
import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import {
	correlatedErrorResponse,
	requestTraceId,
} from "@tedix/worker-kit/request-correlation";
import { getServiceBindingPrincipal } from "../service-principal";
import { enqueueGatewayChangeRecord } from "../services/request-write-queue";

type LedgerRequest = {
	headers: Headers;
	serviceBindingPrincipal?: ReturnType<typeof getServiceBindingPrincipal>;
};

/** Use the gateway's resolved organization, and reject forwarded tool calls. */
export function gatewayLedgerOrganizationId(context: LedgerRequest): string {
	const organizationId = context.headers.get("X-Tedix-Org-Id")?.trim();
	if (
		context.serviceBindingPrincipal !== "mcp-edge" ||
		context.headers.has("X-Tedix-Mcp-Tool-Id") ||
		context.headers.has("X-Tedix-Caller-Type") ||
		!organizationId ||
		organizationId === "system"
	)
		throw new ORPCError("FORBIDDEN", {
			message:
				"Gateway change records require the MCP gateway and an organization",
		});
	return organizationId;
}

export const appendChangeRecord = implement(auditContract.appendChangeRecord)
	.$context<LedgerRequest & { env: Pick<CloudflareEnv, "AUTOMATION_EVENTS"> }>()
	.handler(({ input, context }) => {
		if (!isServiceBinding(context.headers))
			throw new ORPCError("UNAUTHORIZED", {
				message: "Service binding required.",
			});
		const organizationId = gatewayLedgerOrganizationId(context);
		return enqueueGatewayChangeRecord(context.env, organizationId, {
			...input,
			actor: { ...input.actor, organizationId },
		});
	});

const handler = new RPCHandler(
	{ audit: { appendChangeRecord } },
	{
		plugins: [new RequestLimitHandlerPlugin({ maxBodySize: 10 * 1024 * 1024 })],
	},
);

export async function serveGatewayChangeRecordAppend(
	request: Request,
	env: Pick<CloudflareEnv, "AUTOMATION_EVENTS">,
): Promise<Response> {
	const { matched, response } = await handler.handle(request, {
		prefix: "/rpc",
		context: {
			env,
			headers: request.headers,
			serviceBindingPrincipal: getServiceBindingPrincipal(request),
		},
	});
	if (!matched) return new Response(null, { status: 404 });
	return correlatedErrorResponse(response, requestTraceId(request.headers));
}
