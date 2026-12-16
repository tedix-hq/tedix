import { runnerChoiceEffort } from "@tedix/api-contract/schemas/runner-routing";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { os } from "./agent-turn-tool-choice";

export const readOs = os.use(withAuth).use(AUTHZ.messagingRead);

export function refusedRouteName(
	executor: string,
	settings?: { model: string } & Parameters<typeof runnerChoiceEffort>[0],
) {
	return [executor, settings?.model, settings && runnerChoiceEffort(settings)]
		.filter(Boolean)
		.join(" / ")
		.slice(0, 200);
}

/**
 * The whole route judgment, billing admission included, gets this long. The
 * model timeout starts only after admission, so a stalled admission once held
 * chooseTool until the MCP gateway gave up at 15 s.
 */
export const ROUTE_JUDGMENT_DEADLINE_MS = 2_000;
/**
 * Evidence reads still running this long after the choice started are left
 * out. The 30-day outcome summary takes about 1 s and once stalled for 10.7 s.
 */
export const EVIDENCE_DEADLINE_MS = 1_800;
/** The judgment gets what is left of this budget, measured from the start. */
const CHOICE_BUDGET_MS = 2_500;
const MIN_JUDGMENT_MS = 300;
/**
 * Postgres cancels an evidence read this long after its deadline, so the
 * deadline cut always comes first. A cut read left running held the request's
 * background work until Cloudflare cancelled it at 30 s (20 events in 2 h).
 */
export const EVIDENCE_STATEMENT_GRACE_MS = 250;

export type StepTimings = {
	steps: Record<string, number>;
	judgment: string | null;
	/** Evidence reads left out at the deadline. */
	cut: string[];
};

/** The read's result, or `fallback` once `deadlineAt` passes first. */
export async function readByDeadline<T, F>(
	read: Promise<T>,
	deadlineAt: number,
	fallback: F,
	onCut: () => void,
): Promise<T | F> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			read,
			new Promise<F>((resolve) => {
				timer = setTimeout(
					() => {
						onCut();
						resolve(fallback);
					},
					Math.max(0, deadlineAt - Date.now()),
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** One line per choice naming where its time went. */
export function logStepTimings(
	timings: StepTimings,
	startedAt: number,
	answer: { decider?: string; model: string; status: string },
) {
	const entries = Object.entries(timings.steps);
	const slowest = entries.reduce<[string, number] | null>(
		(top, entry) => (!top || entry[1] > top[1] ? entry : top),
		null,
	);
	console.info({
		event: "work_tool_choice_timing",
		totalMs: Date.now() - startedAt,
		slowestStep: slowest?.[0] ?? null,
		steps: timings.steps,
		judgment: timings.judgment,
		cut: timings.cut,
		decider: answer.decider,
		model: answer.model,
		status: answer.status,
	});
}

/**
 * The judgment's result, or "deadline" once the deadline passes first. With
 * less than MIN_JUDGMENT_MS of the choice budget left, it is not asked at all.
 */
export async function judgeWithinDeadline<T>(
	startedAt: number,
	judge: (signal: AbortSignal) => Promise<T>,
): Promise<T | "deadline"> {
	const allowedMs = Math.min(
		ROUTE_JUDGMENT_DEADLINE_MS,
		startedAt + CHOICE_BUDGET_MS - Date.now(),
	);
	if (allowedMs < MIN_JUDGMENT_MS) return "deadline";
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			judge(controller.signal),
			new Promise<"deadline">((resolve) => {
				timer = setTimeout(() => {
					controller.abort(new Error("Jev request timed out"));
					resolve("deadline");
				}, allowedMs);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

export function clefUnavailableReason(code: string) {
	switch (code) {
		case "rate_missing_rate":
			return "no price for clef-flash";
		case "aborted_or_timeout":
			return "request timed out or was cancelled";
		case "off_menu":
			return "provider picked an unoffered route";
		case "transport_configuration_or_request":
			return "request or transport configuration failed";
		default:
			return code.replaceAll("_", " ");
	}
}
