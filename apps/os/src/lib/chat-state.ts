/**
 * Snooze, settle and mark unread, as the chat lists show them. The workspace
 * keeps each person's state; a snooze ends here, on the reader's clock.
 */
import type { WorkspaceChatPersonState } from "@tedix/api-contract/schemas/workspace-chat-state";
import { useEffect, useState } from "react";

export type ChatStateFields = Pick<
	WorkspaceChatPersonState,
	"settledAt" | "snoozedUntil" | "unreadAt"
>;

/** Lays the person's state over the rows that carry a conversation id. */
export function withChatStates<Row extends { id: string }>(
	rows: readonly Row[],
	states: readonly WorkspaceChatPersonState[],
): Array<Row & ChatStateFields> {
	const byId = new Map(states.map((state) => [state.conversationId, state]));
	return rows.map((row) => {
		const state = byId.get(row.id);
		return {
			...row,
			settledAt: state?.settledAt,
			snoozedUntil: state?.snoozedUntil,
			unreadAt: state?.unreadAt,
		};
	});
}

export function isSnoozed(state: ChatStateFields, now: number): boolean {
	return !!state.snoozedUntil && Date.parse(state.snoozedUntil) > now;
}

/** Which collapsed section a row belongs in; a woken chat is in neither. */
export function chatShelf(
	state: ChatStateFields,
	now: number,
): "snoozed" | "settled" | undefined {
	if (isSnoozed(state, now)) return "snoozed";
	return state.settledAt ? "settled" : undefined;
}

/** The longest delay a browser timer takes. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * The time now, read again when the next of these snoozes ends and when the
 * tab is shown again, so a chat comes back on time without a reload.
 */
export function useSnoozeClock(
	rows: readonly { snoozedUntil?: string }[],
): number {
	const [, setTick] = useState(0);
	const now = Date.now();
	let next = Number.POSITIVE_INFINITY;
	for (const row of rows) {
		const at = row.snoozedUntil ? Date.parse(row.snoozedUntil) : Number.NaN;
		if (at > now && at < next) next = at;
	}
	useEffect(() => {
		if (next === Number.POSITIVE_INFINITY) return;
		const wake = () => setTick((tick) => tick + 1);
		const timer = window.setTimeout(
			wake,
			Math.min(Math.max(next - Date.now(), 0), MAX_TIMER_MS),
		);
		// A sleeping computer delays timers.
		document.addEventListener("visibilitychange", wake);
		return () => {
			window.clearTimeout(timer);
			document.removeEventListener("visibilitychange", wake);
		};
	}, [next]);
	return now;
}

const DAY_MS = 86_400_000;

function at(base: Date, daysAhead: number, hour: number): Date {
	const date = new Date(base);
	date.setDate(date.getDate() + daysAhead);
	date.setHours(hour, 0, 0, 0);
	return date;
}

/** Default snooze choices, in the reader's own time zone. */
export function snoozePresets(
	now: Date,
): Array<{ label: string; until: Date }> {
	const evening = at(now, 0, 18);
	const nextMonday = (8 - now.getDay()) % 7 || 7;
	return [
		{ label: "1 hour", until: new Date(now.getTime() + DAY_MS / 24) },
		{ label: "3 hours", until: new Date(now.getTime() + DAY_MS / 8) },
		...(evening.getTime() > now.getTime()
			? [{ label: "This evening", until: evening }]
			: []),
		{ label: "Tomorrow", until: at(now, 1, 9) },
		{ label: "Next week", until: at(now, nextMonday, 9) },
	];
}

/** A `datetime-local` field's value for this moment. */
export function localDateTimeValue(date: Date): string {
	const pad = (part: number) => String(part).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
