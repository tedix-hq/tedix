/**
 * Records one proxied upstream call on the app row (last success, last error,
 * latency window). Best effort: a failed write never changes the tool result.
 * Stores no arguments, results or upstream error text.
 */

import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { coreDb } from "@tedix/db/core-store/scope";
import {
	describeUpstreamFailure,
	recordUpstreamCall,
} from "@tedix/db/queries/mcp-upstream-health";
import type { UpstreamToolOutcome } from "./upstream-mcp-client";

export async function recordUpstreamOutcome(input: {
	env: CoreStoreEnv;
	organizationId: string | undefined;
	appId: string;
	startedAt: number;
	outcome: UpstreamToolOutcome;
}): Promise<void> {
	if (!input.organizationId) return;
	const at = new Date().toISOString();
	const latencyMs = Date.now() - input.startedAt;
	const call = !input.outcome.ok
		? {
				ok: false as const,
				latencyMs,
				at,
				reason: describeUpstreamFailure(input.outcome.status),
			}
		: input.outcome.result?.isError === true
			? {
					ok: false as const,
					latencyMs,
					at,
					reason: "The server reported that the tool failed",
				}
			: { ok: true as const, latencyMs, at };
	try {
		await recordUpstreamCall(coreDb(input.env), {
			organizationId: input.organizationId,
			appId: input.appId,
			call,
		});
	} catch {
		// Health bookkeeping must never fail the tool call.
	}
}
