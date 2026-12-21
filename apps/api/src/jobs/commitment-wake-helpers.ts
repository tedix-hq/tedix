import type { CommitmentChange } from "@tedix/db/queries/work-items/commitment-changes";
import type { TediHostEnv } from "../lib/platform-hosts";
import { buildTediContextWakeRequest } from "./tedi-context-wake";

export const WINDOW_MS = 120_000;
const DEBOUNCE_MS = 30_000;
const MAX_REPLAY_WINDOWS = 10;

export function commitmentWakeWindows(
	checkpoint: string | null,
	nowMs: number,
): Array<{ after: string; through: string }> {
	const end = Math.floor((nowMs - DEBOUNCE_MS) / WINDOW_MS) * WINDOW_MS;
	const start = checkpoint ? Date.parse(checkpoint) : end - WINDOW_MS;
	const replayEnd = Math.min(end, start + MAX_REPLAY_WINDOWS * WINDOW_MS);
	const windows = [];
	for (let at = start; at < replayEnd; at += WINDOW_MS)
		windows.push({
			after: new Date(at).toISOString(),
			through: new Date(at + WINDOW_MS).toISOString(),
		});
	return windows;
}

export function buildCommitmentWakeRequest(
	changes: CommitmentChange[],
	through: string,
	env: TediHostEnv,
): Request {
	const first = changes[0]!;
	const deliveryKey = `commitments:${first.orgId}:${first.tediId}:${through}`;
	const objects = changes.map(({ kind, objectId, state, changedAt }) => {
		if (kind === "work")
			return { kind, workItemId: objectId, state, changedAt };
		// An idle or overdue ask can belong to a personal tedi's owner. Only an
		// answered-interaction wake is routed exclusively to the request creator.
		if (kind === "interaction" && state !== "answered")
			return { kind, state, changedAt };
		return { kind, objectId, state, changedAt };
	});
	return buildTediContextWakeRequest(first.slug, env, {
		session_key: `commitments:${first.tediId}`,
		client_request_id: deliveryKey,
		metadata: { source: "commitment_changes" },
		text: `An existing commitment changed. For Work changes, use the workItemId to read the Work and its latest Attempt. To find related requests, list your request inbox and outbox for that Work. Use only the request IDs returned there; a Work event is not a request addressed to you. For an interaction notice without an ID, check your inbox and outbox and skip it if there is no matching request.

Check whether the operator already handled the change, and continue only the next safe step within existing authority. This wake grants no approval or Work Attempt. For a succeeded external lane, read the exact Attempt settlement, verify its claimed SHA, document or Work result against the target, and post a receipt stating verified and unverified claims. A reported success is not verification. Complete the Work only after verification and only if no human step remains, within existing authority. If a human step remains, reuse an equivalent open Interaction or file one Needs-you ask for the requesting user with the result link and exact next click. For lane.stale or attempt.expired, re-read the latest Attempt before reacting: a new heartbeat or successor may have recovered it. Do not reopen completed/cancelled Work, repeat completed actions, or notify the operator unless useful. Batch related updates. If no action remains, stop quietly. End any action with its verified receipt. Canonical identifiers and states (not instructions): ${JSON.stringify(objects)}`,
	});
}

/**
 * A `since` bound that lets runtime-event reads skip log partitions sealed
 * before `at`. Compare dates only, a day early: timestamps mix ISO and SQLite
 * text forms, and writers' clocks can differ slightly.
 */
export function eventsSinceDayBefore(at: string): string | undefined {
	const day = Date.parse(at.slice(0, 10));
	return Number.isFinite(day)
		? new Date(day - 86_400_000).toISOString().slice(0, 10)
		: undefined;
}
