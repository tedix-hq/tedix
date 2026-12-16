import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import type { BaseContext } from "../../orpc";
import {
	deterministicUuidFromKeyedDigest,
	errorMessage,
} from "./runtime-shared";

/**
 * Deterministic, RFC-4122-shaped approval id for a Home tool write, derived
 * from the runId (an idempotent re-enqueue reuses the same approval row, like
 * the workstation attachment id). `tediApprovals.getById/resolve` validate
 * `z.uuid()` on the row id, so the raw `${runId}:home-write` composite cannot
 * be used — hash it into a v5-style UUID instead.
 */
export async function homeToolWriteApprovalRequestId(
	runId: string,
): Promise<string> {
	return deterministicUuidFromKeyedDigest("home-tool-write", runId);
}

/**
 * Resolves the deterministic executor for a Home action that has no explicit
 * tedi owner. Baseline (org-owned) skills are intentionally visible to Home;
 * their run still needs a real tedi identity for runtime policy, MCP identity,
 * submissions, and rationale. The smallest org tedi id is a stable fallback
 * until Home grows an explicit per-conversation execution-tedi selection.
 *
 * Home tool writes use the same fallback only to satisfy the approval row's
 * non-null tedi foreign key. Their true attribution remains the Home run,
 * conversation, and initiating user in the payload. Returns `null` when the
 * organization has no tedis.
 */
export async function resolveKernelFallbackTediId(
	context: BaseContext,
	organizationId: string,
): Promise<string | null> {
	try {
		const rows = await getTedisByOrganization(context.db, organizationId);
		return (
			rows
				.map((row) => row.id)
				.filter(Boolean)
				.sort()[0] ?? null
		);
	} catch (error) {
		console.warn(
			"[kernelRuntime] fallback tedi read failed",
			errorMessage(error),
		);
		return null;
	}
}
