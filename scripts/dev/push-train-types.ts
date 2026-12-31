import type { GateVerdict } from "./push-gate-failure";

export type Lane = {
	version: 1;
	cwd: string;
	head: string;
	base: string;
	/** null pins a detached HEAD, as used by dispatcher worktrees. */
	branch: string | null;
	dryRun: boolean;
	agentSession?: string;
	authSocket?: string;
};
export type TrainTicket = { file: string; result: string; lane: Lane };
export type TrainResult = { code: number; sha?: string; message: string };
/** "rebuild": only editor builds conflict, so the lane rebuilds in its checkout. */
export type LaneSkipReason = "conflict" | "rebuild" | "scan" | "timeout";
export type CandidateTiming = {
	lanes: {
		ticket: string;
		integrationMs: number;
		result: "included" | LaneSkipReason;
	}[];
	load1: number;
	pushMs: number;
	passed: boolean;
	gates: { name: string; outcome: string; ms: number }[];
};
export type RetryHooks = {
	/** Records the lane's failure as the verdict warrants; returns its refusal sentence. */
	onFailure: (cwd: string, verdict: GateVerdict) => string;
	onPass: (cwd: string) => void;
	onCandidate?: (timing: CandidateTiming) => void;
	onSplit?: (groups: string[][]) => void;
};
