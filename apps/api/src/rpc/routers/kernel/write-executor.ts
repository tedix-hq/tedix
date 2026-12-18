import { wireDeclaredToolClass } from "@tedix/api-contract/utils/tool-declared-class";
import { delegatedClassAllowed } from "@tedix/api-contract/utils/delegated-approvals";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { verifyAction } from "@tedix/api-contract/utils/action-receipt";

/**
 * Kernel — approved-write executor (v1).
 *
 * Executes the ONE provider write call that a human approved. The call is
 * taken EXCLUSIVELY from the server-stored approval payload
 * ({@link HomeToolWritePayload}) — client input from the resolve request
 * never reaches this module. Exactly-once semantics are owned by the caller
 * (kernel-runtime.ts `settleHomeToolWriteApproval`): the approval row's
 * pending→approved conditional update plus a run-level claim guard this
 * executor from ever running twice for the same run.
 *
 * Safety order of operations:
 *   1. `tools/list` for direct providers, or exact Code Mode description,
 *      re-validates the stored tool still exists upstream AND is still not
 *      read-only-annotated (a provider that re-published the tool as something
 *      else between proposal and approval aborts the write). The catalog is
 *      walked under the shared pagination bounds; a walk that hit a bound
 *      reports the tool unverified, never missing. An aggregate descriptor
 *      may supply an authorized native wire name, avoiding sandbox execution;
 *   2. one `tools/call` with the stored args — user-first credential
 *      (X-Tedix-Acting-User = initiatedByUserId), tenant fallback when the
 *      personal connection is missing (the approved hybrid credential model);
 *   3. structured `{ok}` result — the caller persists evidence/transcript.
 *
 * IDENTITY (docs/engineering/product/tedix-os.md): every MCP request is org-scoped
 * service-binding (`X-Service-Binding` + `X-Tedix-Org-Id`, NO tediId) and
 * carries `X-Tedix-Kernel: true` — apps/mcp maps it to the
 * `kernel` audit actor (subjectUserId = initiating human), so the
 * approved write executes attributable to the kernel, not generic service.
 * The executor sends no scopes. After apps/mcp verifies the Home approval
 * receipt for the exact call, it delegates only that tool's required scopes
 * on the API hop; revalidation and read-back calls get none. An agent-started
 * run has no initiating user: the receipt then names the approving human
 * (`X-Tedix-Approved-Home-User`) on the tenant credential, so the write still
 * carries only the approved tool's authority, never the approver's scopes.
 */

import {
	codeModeCanonicalDescribeParams,
	codeModeExecutionParams,
	codeModeResultData,
	parseDescribedCatalog,
} from "./write-codemode";
import {
	boundedError,
	isCredentialMissing,
	listUpstreamTools,
	mcpCall,
	mcpContentText,
	mcpHost,
	reportedWriteFailure,
	type ToolCallResult,
} from "./write-executor-mcp";
import type { HomeToolWritePayload } from "./write-executor-owner-tool";
import { unwrapCallToolResult } from "@tedix/mcp-shared/tool-result";
import { errorMessage } from "@tedix/worker-kit/error-message";
import { deriveApprovalEditableFields } from "@tedix/api-contract/utils/approval-edits";
import { parseToolPolicyMetadata } from "@tedix/api-contract/schemas/tool-policy-metadata";
import * as z from "zod";

export interface WriteExecutorEnv {
	OS_URL?: string;
	MCP_SERVICE?: {
		fetch: (input: string, init?: RequestInit) => Promise<Response>;
	};
	MCP_URL?: string;
	/** Accepted by apps/mcp as the internal service-binding principal. */
	PLATFORM_SERVICE_TOKEN?: string;
}

export type KernelWriteExecutionResult =
	| { ok: true; data: unknown }
	| {
			ok: false;
			error: string;
			/**
			 * The call never reached its target because of the platform itself
			 * (catalog lookup, transport), not because the target refused it or
			 * changed; an owner may try the same approved call once more.
			 */
			retryable?: boolean;
			credentialFailureBeforeDispatch?: boolean;
			rateLimitRetryAfterSeconds?: number;
	  };

/** Where an approved write's execution time went, filled as each step ends. */
export type KernelWriteExecutorTimings = {
	/** Live tool revalidation (exact describe or catalog list). */
	revalidateMs?: number;
	/** The provider tool call(s), including a tenant-credential retry. */
	callMs?: number;
	/** Action-receipt read-back. */
	verifyMs?: number;
	/** Server-owned MCP phase timings retained with the approved-write receipt. */
	gateway?: Record<string, unknown>;
};

/**
 * Execute the approved, server-stored write call exactly as recorded.
 * Never throws — every failure returns `{ok:false}` with a bounded error.
 */
export async function executeApprovedKernelWrite(args: {
	env: WriteExecutorEnv;
	payload: HomeToolWritePayload;
	approvalRequestId?: string;
	/** Human from the resolved approval, distinct from the initiating user. */
	approvedWorkResponderUserId?: string;
	/**
	 * Human who approved the call. An agent-started run has no initiator, so
	 * the approval receipt is matched against this person instead. It names the
	 * receipt's principal only: the call runs on the tenant credential, never
	 * on the approver's personal credential or user scopes.
	 */
	approvedByUserId?: string;
	delegatedApproval?: boolean;
	timings?: KernelWriteExecutorTimings;
}): Promise<KernelWriteExecutionResult> {
	const { env, payload } = args;
	const timings = args.timings ?? {};
	const since = (startedAt: number) => Date.now() - startedAt;
	if (!env.MCP_SERVICE || !env.MCP_URL) {
		return { ok: false, error: "MCP service binding is not configured" };
	}

	try {
		const host = mcpHost(env.MCP_URL, payload.appSlug);

		// Re-validate the stored tool still exists upstream before calling — the
		// provider catalog may have changed between proposal and approval.
		const transport = payload.transport ?? "direct";
		const revalidateStartedAt = Date.now();
		// A successful exact describe verifies the Code Mode surface itself.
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
		timings.revalidateMs = since(revalidateStartedAt);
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

		// One tools/call with the STORED args — user-first credential, tenant
		// fallback when the personal connection is missing.
		// A Code Mode receipt is bound to the projected callable, which its
		// approval gate supplies independently of the native wire name.
		const callStored = async (
			callArgs: Record<string, unknown>,
		): Promise<KernelWriteExecutionResult> => {
			const nativeName = described?.native?.name;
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
				/^projects\.(?:create|pause|resume|archive)_factory$/.test(
					payload.toolName,
				)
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
				console.warn(
					"[kernel.writeExec] personal cred missing — tenant fallback",
					{ appSlug: payload.appSlug, tool: payload.toolName },
				);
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
			timings.callMs = (timings.callMs ?? 0) + since(callStartedAt);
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
						listed.items.find((candidate) => candidate.name === readName)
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
			timings.verifyMs = (timings.verifyMs ?? 0) + since(verifyStartedAt);
			return {
				ok: true,
				data:
					data && typeof data === "object" && !Array.isArray(data)
						? { ...data, actionReceipt }
						: { result: data, actionReceipt },
			};
		};
		const first = await callStored(payload.args);
		const extras = payload.additionalArgs ?? [];
		if (!first.ok || extras.length === 0) return first;
		// A batch of Work items: each further item is its own call with its own
		// receipt. A later failure says exactly what was already created.
		const created: unknown[] = [];
		for (const [index, extra] of extras.entries()) {
			const next = await callStored(extra);
			if (!next.ok)
				return {
					ok: false,
					error: boundedError(
						`Created ${index + 1} of ${extras.length + 1} Work items; item ${index + 2} failed: ${next.error}`,
					),
				};
			created.push(next.data);
		}
		return {
			ok: true,
			data: { ...(first.data as Record<string, unknown>), batch: created },
		};
	} catch (error) {
		return { ok: false, error: boundedError(errorMessage(error)) };
	}
}
