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

import { errorMessage } from "@tedix/worker-kit/error-message";
import {
	dispatchApprovedWrite,
	validateApprovedWriteTool,
} from "./write-executor-dispatch";
import { boundedError, mcpHost } from "./write-executor-mcp";
import type { HomeToolWritePayload } from "./write-executor-owner-tool";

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
	if (!env.MCP_SERVICE || !env.MCP_URL) {
		return { ok: false, error: "MCP service binding is not configured" };
	}

	try {
		const host = mcpHost(env.MCP_URL, payload.appSlug);

		const write = { ...args, host, timings };
		const validated = await validateApprovedWriteTool(write);
		if (!validated.ok) return validated;

		const dispatch = { ...write, target: validated.target };
		const callStored = (callArgs: Record<string, unknown>) =>
			dispatchApprovedWrite(dispatch, callArgs);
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
