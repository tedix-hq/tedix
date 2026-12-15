import type { LedgerRowRef } from "@tedix/context-core/request-ledger";
import {
	AGENT_SESSION_REQUEST_ACTIVE_STATUSES,
	AGENT_SESSION_REQUEST_LIST_LIMIT,
	type AgentSessionEventBodyStore,
	listAgentSessionRequests,
} from "@tedix/db/queries/agent-session-requests";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { AgentSessionRequestRow } from "@tedix/db/schema/agent-session-requests";
import type { WorkAgentSessionHarness } from "@tedix/db/schema/work-agent-sessions";
import { createTelemetryWriter } from "@tedix/worker-kit/telemetry";

const LEDGER_DROPPED_ROWS_IN_PROMPT = 40;
export const writeInferenceDiagnostic = createTelemetryWriter(
	"agent-session-request-ledger",
);

export function recordSkippedInference(
	surface: "agent-session-request-reflector" | "agent-session-lesson-reflector",
	reason: "no_active_rows" | "no_recovery_evidence" | "covered_recovery",
) {
	writeInferenceDiagnostic(() =>
		console.info({
			event: "agent_session.inference_skipped",
			surface,
			reason,
		}),
	);
}

export interface SessionScope {
	eventBodies?: AgentSessionEventBodyStore;
	organizationId: string;
	userId: string;
	harness: WorkAgentSessionHarness;
	sessionKey: string;
}

export function refs(rows: readonly AgentSessionRequestRow[]): {
	prompt: LedgerRowRef[];
	byRef: Map<string, AgentSessionRequestRow>;
} {
	const byRef = new Map<string, AgentSessionRequestRow>();
	const prompt = rows.map((row, index) => {
		const ref = `r${index + 1}`;
		byRef.set(ref, row);
		return {
			ref,
			text: row.text,
			status: row.status,
			kind: row.kind,
			evidence: row.evidence,
			sourceAt: row.sourceAt,
			laneRunning: row.laneRunning,
		};
	});
	return { prompt, byRef };
}

/** The session's newest active rows, oldest first, as the models see them. */
export async function activeRows(db: DbQueryClient, scope: SessionScope) {
	const rows = await listAgentSessionRequests(db, {
		...scope,
		statuses: AGENT_SESSION_REQUEST_ACTIVE_STATUSES,
		limit: AGENT_SESSION_REQUEST_LIST_LIMIT,
		newestFirst: true,
	});
	// Long sessions pile up rows already flagged as dropped (160 of 200 in the
	// busiest session on 22 Nov), and every turn paid to resend them. Keep the
	// newest few so a late completion can still close them.
	let dropped = 0;
	return rows
		.filter(
			(row) =>
				row.status !== "dropped_risk" ||
				++dropped <= LEDGER_DROPPED_ROWS_IN_PROMPT,
		)
		.reverse();
}

export async function sourceKey(parts: readonly string[]): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(parts.join("\u0000")),
	);
	return [...new Uint8Array(digest)]
		.slice(0, 16)
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}

export const normalized = (text: string) =>
	text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
