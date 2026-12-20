import type { TedixMcpRuntimeBinding } from "@tedix/mcp-client-core/runtime";
import {
	EMBEDDED_WORK_LIST_CALLABLE,
	listEmbeddedCustomerWork,
	requireEmbeddedCustomerWorkItem,
} from "./embedded-portable-work";
import { resolveBrainBridgePlatformClient } from "./platform-client-factory";

export {
	embeddedPortableRows,
	isEmbeddedCustomerVisibleWorkItem,
	projectEmbeddedCustomerWorkItem,
	projectEmbeddedCustomerWorkResult,
} from "./embedded-portable-work";

const EMBEDDED_WORK_COMMENT_ROLES = new Set([
	"owner",
	"admin",
	"administrator",
	"manager",
]);

const EMBEDDED_WORK_CALLABLES = {
	events: "work.list_work_item_events",
	comment: "work.add_work_item_comment",
} as const;

function workItemId(args: Record<string, unknown>): string {
	const id = typeof args.id === "string" ? args.id.trim() : "";
	if (!id) throw new Error("Embedded Work operation requires a Work Item id");
	return id;
}

/** Signed Tedi/session authority owns tenant selection; browser args never do. */
function withoutCallerTenantSelectors(
	args: Record<string, unknown>,
): Record<string, unknown> {
	const {
		orgId: _orgId,
		organizationId: _organizationId,
		tenantId: _tenantId,
		tediId: _tediId,
		...bounded
	} = args;
	return bounded;
}

/**
 * Apply the server-owned embedded Work boundary around the otherwise generic
 * MCP callable. Reads return allowlisted DTOs; event preparation returns only
 * the addressed visible item; writes first prove the target is visible.
 */
export async function executeEmbeddedPortableCall(input: {
	callable: string;
	args: Record<string, unknown>;
	authority: {
		allowedCallables: readonly string[];
		hostOrganizationId: string;
		hostUserId: string;
		hostUserLabel?: string;
		hostRole?: string;
	};
	execute: (
		callable: string,
		args: Record<string, unknown>,
	) => Promise<unknown>;
}): Promise<unknown> {
	const tenantBoundArgs = withoutCallerTenantSelectors(input.args);
	if (input.callable === EMBEDDED_WORK_LIST_CALLABLE) {
		return listEmbeddedCustomerWork({
			args: tenantBoundArgs,
			execute: input.execute,
		});
	}
	if (
		input.callable === EMBEDDED_WORK_CALLABLES.events ||
		input.callable === EMBEDDED_WORK_CALLABLES.comment
	) {
		const item = await requireEmbeddedCustomerWorkItem({
			execute: input.execute,
			authority: input.authority,
			id: workItemId(tenantBoundArgs),
		});
		if (input.callable === EMBEDDED_WORK_CALLABLES.events) {
			return { data: [item], pagination: { total: 1, hasMore: false } };
		}
	}
	return input.execute(
		input.callable,
		embeddedPortableArgs(input.callable, tenantBoundArgs, input.authority),
	);
}

export async function executeEmbeddedPortableTool(input: {
	embeddedSessionToken?: string;
	env: Cloudflare.Env;
	tediId: string;
	orgId: string;
	authority: {
		hostOrganizationId: string;
		hostUserId: string;
		hostUserLabel?: string;
		hostRole?: string;
		hostTenantArgument: string;
		hostTenantNamespace: string;
		sessionKey: string;
		allowedCallables: readonly string[];
	};
	callable: string;
	args: Record<string, unknown>;
	signal?: AbortSignal;
}): Promise<unknown> {
	assertPortableCallable(input.callable, input.authority);
	const { AgentMcpRuntime } = await import("./mcp-client-runtime");
	const runtime = new AgentMcpRuntime(input.env, input.tediId, input.orgId);
	await runtime.ensureSynced();
	const platform = await resolveBrainBridgePlatformClient({
		env: input.env,
		tediId: input.tediId,
		orgId: input.orgId,
	});
	if (!platform) throw new Error("Portable tool platform unavailable");
	const binding: TedixMcpRuntimeBinding & { platform: typeof platform } = {
		conversationId: `embedded-webmcp:${input.authority.sessionKey}`,
		runId: `${input.tediId}:embedded-webmcp:${crypto.randomUUID()}`,
		traceId: crypto.randomUUID(),
		toolArgumentConstraints: {
			[input.authority.hostTenantArgument]: input.authority.hostOrganizationId,
		},
		toolNamespacePrefix: input.authority.hostTenantNamespace,
		toolAllowedCallables: input.authority.allowedCallables,
		embeddedSessionToken: input.embeddedSessionToken,
		platform,
	};
	runtime.bindTurn(binding);
	try {
		const execute = async (callable: string, args: Record<string, unknown>) => {
			const outcome = await runtime.executeTool(
				"tedix_mcp_call_tool",
				{
					callable,
					args: bindEmbeddedPortableTenantArgs(callable, args, input.authority),
				},
				{ signal: input.signal, binding },
			);
			return outcome && typeof outcome === "object" && "result" in outcome
				? (outcome as { result: unknown }).result
				: outcome;
		};
		return await executeEmbeddedPortableCall({
			callable: input.callable,
			args: input.args,
			authority: input.authority,
			execute,
		});
	} finally {
		runtime.clearTurn();
	}
}

/** Direct browser calls bypass the model adapter's toolArgumentConstraints. */
export function bindEmbeddedPortableTenantArgs(
	callable: string,
	args: Record<string, unknown>,
	authority: {
		hostTenantNamespace: string;
		hostTenantArgument: string;
		hostOrganizationId: string;
	},
): Record<string, unknown> {
	if (!callable.startsWith(`${authority.hostTenantNamespace}.`)) return args;
	return {
		...args,
		[authority.hostTenantArgument]: authority.hostOrganizationId,
	};
}

export function embeddedPortableArgs(
	callable: string,
	args: Record<string, unknown>,
	authority: {
		hostOrganizationId: string;
		hostUserId: string;
		hostUserLabel?: string;
		hostRole?: string;
	},
): Record<string, unknown> {
	if (callable !== "work.add_work_item_comment") return args;
	if (
		!EMBEDDED_WORK_COMMENT_ROLES.has(
			String(authority.hostRole || "")
				.trim()
				.toLowerCase(),
		)
	) {
		throw new Error("Host role is not allowed to comment on embedded Work");
	}
	return {
		...args,
		metadata: {
			embeddedActor: {
				hostOrganizationId: authority.hostOrganizationId,
				hostUserId: authority.hostUserId,
				hostUserLabel: authority.hostUserLabel ?? null,
				hostRole: authority.hostRole ?? null,
			},
		},
	};
}

export function assertPortableCallable(
	callable: string,
	authority: {
		hostTenantNamespace: string;
		allowedCallables: readonly string[];
	},
): void {
	if (!authority.allowedCallables.includes(callable)) {
		throw new Error("Portable tool is not admitted for this session");
	}
}
