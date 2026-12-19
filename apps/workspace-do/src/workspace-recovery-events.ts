import {
	getLatestOsWorkspaceEventCursor,
	listOsWorkspaceEventsAfter,
} from "@tedix/db/queries/os-workspace-events";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	CHANGE_HINT_PILOT_LIMIT,
	type WorkspaceChangeHint,
} from "./event-ledger";
import {
	eventsReplayedMarker,
	markerKey,
	type EventWitness,
	type WorkspaceRecoveryContext,
} from "./workspace-recovery-record";

function orderedChangeHints(history: WorkspaceChangeHint[]): string {
	return JSON.stringify(history.map(({ cursor, kind }) => [cursor, kind]));
}

export async function eventWitness(
	history: WorkspaceChangeHint[],
): Promise<EventWitness> {
	return {
		head: history.at(-1)?.cursor ?? 0,
		count: history.length,
		historySha256: await sha256Hex(orderedChangeHints(history)),
	};
}

export function requireEventParity(
	actual: EventWitness,
	expected: EventWitness,
): void {
	if (
		actual.head !== expected.head ||
		actual.count !== expected.count ||
		actual.historySha256 !== expected.historySha256
	)
		throw new Error("Workspace event head or replay history diverged");
}

export async function catchUpRecoveryEvents(
	{ input, shared }: WorkspaceRecoveryContext,
	expectedHead: number,
	restoredReplay?: EventWitness,
): Promise<EventWitness> {
	const { ctx, scope } = input;
	const source = await listOsWorkspaceEventsAfter(shared, {
		organizationId: scope.organizationId,
		workspaceId: scope.workspaceId,
		after: 0,
		limit: CHANGE_HINT_PILOT_LIMIT + 1,
	});
	const expected = await eventWitness(source);
	if (
		expected.head !==
		(await getLatestOsWorkspaceEventCursor(shared, {
			organizationId: scope.organizationId,
			workspaceId: scope.workspaceId,
		}))
	)
		throw new Error("Workspace event source moved while reading the pilot");
	if (restoredReplay) requireEventParity(expected, restoredReplay);
	const suffix = source.filter(({ cursor }) => cursor > expectedHead);
	const actual = ctx.storage.transactionSync(() => {
		input.replayChangeHints(expectedHead, suffix);
		const history = input.readChangeHints(scope);
		if (
			orderedChangeHints(history) !== orderedChangeHints(source) ||
			orderedChangeHints(input.readChangeHints(scope, expectedHead)) !==
				orderedChangeHints(suffix)
		)
			throw new Error("Workspace event head or replay history diverged");
		if (restoredReplay) ctx.storage.kv.put(markerKey, eventsReplayedMarker);
		return history;
	});
	return eventWitness(actual);
}
