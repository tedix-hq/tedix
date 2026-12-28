/**
 * Compares the T3 turns this runner watches. T3 can keep answering reads while
 * no turn moves, so one turn alone cannot tell an outage from a stuck agent:
 * silence shared by every turn is T3 not responding.
 */
import { AGENT_STALL_WARNING_MS } from "../../agent-runtime";

/** Changes this soon after a turn is watched are its start-up, not an answer. */
const startupMs = 2 * 60_000;
/** How long a silent turn waits for T3 before it ends as an outage. */
export const T3_OUTAGE_WAIT_MS = 4 * 60 * 60_000;
/** How long a waiting turn has to move again once T3 answers. */
const recoveryMs = 3 * AGENT_STALL_WARNING_MS;

type Turn = {
	startedAt: number;
	movedAt: number;
	progress?: string;
	heldAt?: number;
	recoveredAt?: number;
};

export function createT3Silence(now: () => number = Date.now) {
	const turns = new Set<Turn>();
	const silent = (turn: Turn) => now() - turn.movedAt >= AGENT_STALL_WARNING_MS;
	const outage = () => {
		const rows = [...turns];
		if (rows.some((turn) => turn.heldAt && !turn.recoveredAt)) return true;
		return (
			rows.filter(silent).length > 1 &&
			!rows.some(
				(turn) => !silent(turn) && turn.movedAt - turn.startedAt > startupMs,
			)
		);
	};
	return {
		/** True while T3 is not responding: take no new T3 task. */
		outage,
		watch() {
			const turn: Turn = { startedAt: now(), movedAt: now() };
			turns.add(turn);
			return {
				/** A read of the turn; a changed digest is an answer from T3. */
				read(progress: string) {
					const first = turn.progress === undefined;
					if (turn.progress === progress) return;
					turn.progress = progress;
					if (first) return;
					turn.movedAt = now();
					delete turn.heldAt;
					delete turn.recoveredAt;
					if (turn.movedAt - turn.startedAt <= startupMs) return;
					for (const other of turns)
						if (other.heldAt) other.recoveredAt ??= turn.movedAt;
				},
				/**
				 * What to do with a turn about to be stopped for silence: keep
				 * waiting, or stop it as its own stall or as a T3 outage.
				 */
				stall(): "wait" | "stall" | "outage" {
					if (turn.recoveredAt)
						return now() - turn.recoveredAt < recoveryMs ? "wait" : "stall";
					if (!turn.heldAt && !outage()) return "stall";
					turn.heldAt ??= now();
					return now() - turn.heldAt < T3_OUTAGE_WAIT_MS ? "wait" : "outage";
				},
				close() {
					turns.delete(turn);
				},
			};
		},
	};
}

/** One per runner process, shared by every T3 turn it watches. */
export const t3Silence = createT3Silence();
