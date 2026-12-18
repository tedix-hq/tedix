import type { CallToolResult } from "@modelcontextprotocol/server";
import { hashValue } from "@tedix/agent-governance/hash";
import type { ChangeRecord } from "@tedix/agent-governance/types";
import { z } from "zod";
import type {
	GateTool,
	GatewayCallGates,
	LedgerContext,
} from "./gateway-adapters";
import type { ToolGatewayRouteState } from "./handler-types";
import { resolveToolRiskPolicy } from "./tool-risk-policy";

export function readRetryAfter(result: CallToolResult): number | undefined {
	const security = result._meta?.["com.tedix/security"] as
		| { rateLimit?: { retryAfterSeconds?: number } }
		| undefined;
	return security?.rateLimit?.retryAfterSeconds;
}

export const sleep = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

export const errorMessage = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

/** `promise`, or a rejection once `ms` pass; the timer is always cleared. */
export async function withTimeout<T>(
	promise: Promise<T>,
	ms: number,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("change record write timed out")),
					ms,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * What ran the call and which run made it, from the Worker's own release
 * metadata and the verified caller identity. Never from client input.
 */
export function gatewayChangeContext(
	agent: LedgerContext,
	policyDigest: string | undefined,
	toolGateway?: ToolGatewayRouteState,
): Pick<ChangeRecord, "environment" | "parent"> {
	const env = agent.env as
		| { GIT_SHA?: string; WORKER_VERSION?: { id?: string } }
		| undefined;
	const identity = agent.callerIdentity;
	const productSha =
		env?.GIT_SHA && env.GIT_SHA !== "unknown" ? env.GIT_SHA : undefined;
	const harness = identity?.ownerHostHarness ?? identity?.externalAgentHarness;
	const model = identity?.ownerHostModel ?? identity?.externalAgentModel;
	const environment = {
		...(productSha ? { productSha } : {}),
		...(env?.WORKER_VERSION?.id
			? { workerVersionId: env.WORKER_VERSION.id }
			: {}),
		...(harness
			? { harness }
			: identity?.authType === "tedi"
				? { harness: "tedi" }
				: {}),
		...(model ? { model } : {}),
		...(policyDigest ? { policyDigest } : {}),
		...(toolGateway?.applied
			? {
					toolGateway: {
						revisionId: toolGateway.applied.revisionId,
						version: toolGateway.applied.version,
						endpoint: toolGateway.applied.endpoint,
					},
				}
			: {}),
	};
	const runId = identity?.requestRunId ?? identity?.skillRunId;
	const rootRunId =
		identity?.requestRootRunId && identity.requestRootRunId !== runId
			? identity.requestRootRunId
			: undefined;
	const parent = {
		...(runId ? { runId } : {}),
		...(rootRunId ? { rootRunId } : {}),
	};
	return {
		...(Object.keys(environment).length ? { environment } : {}),
		...(Object.keys(parent).length ? { parent } : {}),
	};
}

/** `hashValue` of the policy inputs the gates read for this tool. */
export async function gatewayPolicyDigest(
	gates: Pick<GatewayCallGates, "tool" | "annotations">,
): Promise<string> {
	return hashValue({
		riskPolicy: resolveToolRiskPolicy({ meta: gates.tool.meta ?? null }),
		annotations: gates.annotations ?? null,
		writeCapability: gates.tool.writeCapability ?? null,
	});
}

/** Same check as the stored record's `subject.id`, so a write never fails on it. */
export const isUuid = (value: unknown): value is string =>
	z.uuid().safeParse(value).success;

/**
 * The Work Item a call to one of Tedix's own API tools is about, so the
 * ledger can be read by task. A `workItems/...` endpoint names the item in
 * `id`; any other API tool names it in `workItemId`. Calls that name no
 * item, or two different ones, or a list of them, get no subject.
 */
export function workItemSubject(
	tool: Pick<GateTool, "config">,
	args: Record<string, unknown>,
): ChangeRecord["subject"] {
	const config = tool.config;
	if (config?.transport !== "rpc") return undefined;
	const ids = new Set<string>();
	if (
		typeof config.endpoint === "string" &&
		config.endpoint.startsWith("workItems/") &&
		isUuid(args.id)
	)
		ids.add(args.id.toLowerCase());
	if (isUuid(args.workItemId)) ids.add(args.workItemId.toLowerCase());
	const [id] = ids;
	return ids.size === 1 && id ? { kind: "work_item", id } : undefined;
}
