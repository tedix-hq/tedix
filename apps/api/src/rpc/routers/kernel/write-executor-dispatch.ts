import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { parseToolPolicyMetadata } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { verifyAction } from "@tedix/api-contract/utils/action-receipt";
import { deriveApprovalEditableFields } from "@tedix/api-contract/utils/approval-edits";
import { delegatedClassAllowed } from "@tedix/api-contract/utils/delegated-approvals";
import { wireDeclaredToolClass } from "@tedix/api-contract/utils/tool-declared-class";
import { unwrapCallToolResult } from "@tedix/mcp-shared/tool-result";
import * as z from "zod";
import {
	codeModeCanonicalDescribeParams,
	codeModeExecutionParams,
	codeModeResultData,
	type KernelWriteTransport,
	parseDescribedCatalog,
} from "./write-codemode";
import type {
	KernelWriteExecutionResult,
	KernelWriteExecutorTimings,
	WriteExecutorEnv,
} from "./write-executor";
import {
	boundedError,
	isCredentialMissing,
	listUpstreamTools,
	mcpCall,
	mcpContentText,
	type McpTool,
	reportedWriteFailure,
	type ToolCallResult,
} from "./write-executor-mcp";
import type { HomeToolWritePayload } from "./write-executor-owner-tool";

type ValidatedWriteTool = {
	transport: KernelWriteTransport;
	nativeName: string | undefined;
	listedTools: McpTool[];
};

type WriteTarget = {
	env: WriteExecutorEnv;
	host: string;
	payload: HomeToolWritePayload;
	timings: KernelWriteExecutorTimings;
};

export async function validateApprovedWriteTool(
	args: WriteTarget & { delegatedApproval?: boolean },
): Promise<
	{ ok: true; target: ValidatedWriteTool } | { ok: false; error: string }
> {
	const { env, host, payload, timings } = args;
	const transport = payload.transport ?? "direct";
	const revalidateStartedAt = Date.now();
	const listed =
		transport === "direct"
			? await listUpstreamTools(
					env,
					host,
					payload.organizationId,
					payload.initiatedByUserId ?? undefined,
				)
			: { items: [], truncated: false };
	const describe = (params: Record<string, unknown>) =>
		mcpCall(
			env,
			host,
			payload.organizationId,
			"tools/call",
			params,
			payload.initiatedByUserId ?? undefined,
		);
	// A large schema (create_os_output's) comes back behind a result handle;
	// page it as the proposal did instead of reporting the tool missing.
	const described =
		transport === "codemode"
			? (
					await parseDescribedCatalog(
						await describe(codeModeCanonicalDescribeParams(payload.toolName)),
						describe,
					)
				).find((candidate) => candidate.name === payload.toolName)
			: undefined;
	const tool =
		described ??
		listed.items.find((candidate) => candidate.name === payload.toolName);
	timings.revalidateMs = Date.now() - revalidateStartedAt;
	if (!tool) {
		return {
			ok: false,
			error:
				listed.truncated && transport !== "codemode"
					? `Tool "${payload.toolName}" could not be verified on ${payload.appSlug}: its tool catalog exceeded the pagination bound`
					: `Tool "${payload.toolName}" is no longer available on ${payload.appSlug}`,
		};
	}
	if (tool.annotations?.readOnlyHint === true) {
		// The approval was for a write; a tool republished as read-only means
		// the stored call no longer matches what was approved.
		return {
			ok: false,
			error: `Tool "${payload.toolName}" was re-published as read-only; aborting the approved write`,
		};
	}

	if (
		args.delegatedApproval &&
		!delegatedClassAllowed({
			actionClass: "change",
			declaredClass: wireDeclaredToolClass(tool._meta),
		})
	)
		return {
			ok: false,
			error:
				"The live tool class is not a reversible internal write; the owner must review it",
		};
	if (payload.approverEdits?.changes.length) {
		const editable = deriveApprovalEditableFields({
			inputSchema: tool.inputSchema,
			declared: parseToolPolicyMetadata(tool._meta)?.approvalEditableFields,
		});
		const disallowed = payload.approverEdits.changes.find(
			(change) => !editable.some((field) => field.name === change.field),
		);
		if (disallowed)
			return {
				ok: false,
				error: `Edited field "${disallowed.field}" is not editable under the live tool policy`,
			};
		try {
			if (!tool.inputSchema)
				throw baseErrorConstructors.BAD_GATEWAY({
					message: "missing schema",
				});
			const schema = { type: "object", ...tool.inputSchema };
			const checked = z
				.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0])
				.safeParse(payload.args);
			if (!checked.success) {
				const path = checked.error.issues[0]?.path.join(".") || "arguments";
				return {
					ok: false,
					error: `Edited arguments do not match the live tool schema at ${path}; request a new approval`,
				};
			}
		} catch {
			return {
				ok: false,
				error:
					"Edited arguments could not be validated against the live tool schema; request a new approval",
			};
		}
	}
	return {
		ok: true,
		target: {
			transport,
			nativeName: described?.native?.name,
			listedTools: listed.items,
		},
	};
}

export async function dispatchApprovedWrite(
	args: WriteTarget & {
		approvalRequestId?: string;
		approvedWorkResponderUserId?: string;
		approvedByUserId?: string;
		target: ValidatedWriteTool;
	},
	callArgs: Record<string, unknown>,
): Promise<KernelWriteExecutionResult> {
	const { env, host, payload, timings, target } = args;
	const { transport, nativeName, listedTools } = target;
	// A Code Mode receipt is bound to the projected callable, which its
	// approval gate supplies independently of the native wire name.
	const params = nativeName
		? { name: nativeName, arguments: callArgs }
		: transport === "codemode"
			? codeModeExecutionParams(payload.toolName, callArgs)
			: { name: payload.toolName, arguments: callArgs };
	if (args.approvalRequestId)
		params._meta = {
			"com.tedix/homeApprovalRequestId": args.approvalRequestId,
			...(nativeName
				? { "com.tedix/homeApprovalToolName": payload.toolName }
				: {}),
		};
	const approvedWorkResponderUserId =
		/(?:^|\.|__)respond_work_interaction$/.test(payload.toolName)
			? args.approvedWorkResponderUserId
			: undefined;
	const approvedFactoryRequestId =
		/^projects\.(?:create|pause|resume|archive)_factory$/.test(payload.toolName)
			? args.approvalRequestId
			: undefined;
	const callStartedAt = Date.now();
	let result = (await mcpCall(
		env,
		host,
		payload.organizationId,
		"tools/call",
		params,
		payload.initiatedByUserId ?? undefined,
		approvedWorkResponderUserId,
		approvedFactoryRequestId,
		// An agent-started run has no initiator: the receipt names the
		// approver, and the call already runs on the tenant credential.
		!payload.initiatedByUserId && args.approvalRequestId
			? args.approvedByUserId
			: undefined,
	)) as ToolCallResult | null;
	if (payload.initiatedByUserId && isCredentialMissing(result)) {
		console.warn("[kernel.writeExec] personal cred missing — tenant fallback", {
			appSlug: payload.appSlug,
			tool: payload.toolName,
		});
		// Tenant credential, but the approval receipt still names its member.
		result = (await mcpCall(
			env,
			host,
			payload.organizationId,
			"tools/call",
			params,
			undefined,
			approvedWorkResponderUserId,
			approvedFactoryRequestId,
			args.approvalRequestId ? payload.initiatedByUserId : undefined,
		)) as ToolCallResult | null;
	}
	timings.callMs = (timings.callMs ?? 0) + (Date.now() - callStartedAt);
	const gatewayTimings = result?._meta?.["com.tedix/timings"];
	if (
		gatewayTimings &&
		typeof gatewayTimings === "object" &&
		!Array.isArray(gatewayTimings)
	)
		timings.gateway = gatewayTimings as Record<string, unknown>;
	if (!result) {
		return { ok: false, error: "Provider tool call failed (transport)" };
	}
	if (result.isError) {
		return {
			ok: false,
			error: boundedError(
				mcpContentText(result.content) ?? result.content ?? result,
			),
		};
	}
	const data =
		transport === "codemode" && !nativeName
			? codeModeResultData(result)
			: unwrapCallToolResult(result, nativeName ?? payload.toolName);
	const failure = reportedWriteFailure(data);
	if (failure !== null) return { ok: false, error: boundedError(failure) };
	const verifyStartedAt = Date.now();
	const actionReceipt = await verifyAction({
		operation: payload.toolName,
		args: callArgs,
		result: data,
		actor: payload.initiatedByUserId
			? `kernel on behalf of user:${payload.initiatedByUserId}`
			: "kernel",
		origin: env.OS_URL ?? "",
		read: async (name, input) => {
			const readName =
				transport === "codemode"
					? `${payload.toolName.split(/\.|__/)[0]}.${name}`
					: `${payload.toolName.split(/\.|__/)[0]}__${name}`;
			if (
				transport === "direct" &&
				listedTools.find((candidate) => candidate.name === readName)
					?.annotations?.readOnlyHint !== true
			)
				throw baseErrorConstructors.FORBIDDEN({
					message: "Read-back tool is not verified read-only",
				});
			const readResult = (await mcpCall(
				env,
				host,
				payload.organizationId,
				"tools/call",
				transport === "codemode"
					? codeModeExecutionParams(readName, input)
					: { name: readName, arguments: input },
				payload.initiatedByUserId ?? undefined,
			)) as ToolCallResult | null;
			if (!readResult || readResult.isError)
				throw baseErrorConstructors.BAD_GATEWAY({
					message: "Read-back unavailable",
				});
			return transport === "codemode"
				? codeModeResultData(readResult)
				: unwrapCallToolResult(readResult, readName);
		},
	});
	timings.verifyMs = (timings.verifyMs ?? 0) + (Date.now() - verifyStartedAt);
	return {
		ok: true,
		data:
			data && typeof data === "object" && !Array.isArray(data)
				? { ...data, actionReceipt }
				: { result: data, actionReceipt },
	};
}
