import { isRecord } from "@tedix/api-contract/utils/is-record";
import { truncate } from "./work-format";
import { collectHandoffDiff, HANDOFF_DIFF_LIMIT } from "./work-handoff-prompt";
import { boardCall } from "./work-native";

export {
	assertHandoffPolicy,
	renderHandoffPrompt,
} from "./work-handoff-prompt";

// ─── Bounded handoff context ─────────────────────────────────────────────────
// Every section is capped so the receiving provider gets the state that decides
// its next step, not the Work Item's entire history.
const HANDOFF_OUTCOME_LIMIT = 800;
const HANDOFF_PLAN_LIMIT = 1500;
const HANDOFF_HISTORY_ROWS = 5;
const HANDOFF_HISTORY_TEXT = 300;
const HANDOFF_EVIDENCE_ROWS = 10;
const HANDOFF_EVIDENCE_URI = 200;
const HANDOFF_ATTEMPT_ROWS = 5;

interface HandoffPolicy {
	state: string;
	ready: boolean | null;
	reasons: string[];
}

interface HandoffLiveAttempt {
	id: string;
	runtimeState: string;
	executor: string;
	session: string;
	expiresAt: string | null;
}

export interface HandoffBundle {
	policy: HandoffPolicy;
	liveAttempt: HandoffLiveAttempt | null;
	goal: { title: string; doneLooksLike: string; outcomeComplete: boolean };
	constraints: string[];
	plan: { text: string; truncated: boolean };
	history: string[];
	diff: { available: boolean; text: string; truncated: boolean };
	evidence: string[];
	included: string[];
	omissions: string[];
}

/**
 * Assemble the bounded context a provider handoff carries: latest goal,
 * constraints, plan, selected history, local diff and evidence links, plus the
 * readiness policy check and the live Attempt (authority) it must not inherit.
 * `included`/`omissions` are shown verbatim so the receiver knows what it did
 * not get.
 */
export async function buildHandoffBundle(
	ctx: Parameters<typeof boardCall>[0] & {
		handoffLocalDiff?: () => HandoffBundle["diff"];
	},
	id: string,
	item: Record<string, unknown>,
	raw: Record<string, unknown>,
): Promise<HandoffBundle> {
	const included = [
		"latest goal and accepted outcome",
		"work constraints",
		"plan (bounded)",
		`selected history (newest ${HANDOFF_HISTORY_ROWS} comments, newest attempt)`,
		"local working-tree diff summary",
		"evidence links",
		"readiness policy check",
	];
	const omissions = [
		"comment and event history beyond the selected window (`tedix work context` / `tedix work events`)",
		"attempt transcripts, runner output and telemetry",
	];
	const [readiness, attempts] = await Promise.all([
		boardCall(ctx, "work.get_work_item_readiness", { id }),
		boardCall(ctx, "work.list_work_attempt_cli_rows", {
			id,
			limit: HANDOFF_ATTEMPT_ROWS,
		}),
	]);

	let policy: HandoffPolicy = {
		state: "unverified",
		ready: null,
		reasons: [],
	};
	if (
		!readiness.error &&
		isRecord(readiness.value) &&
		typeof readiness.value.state === "string"
	) {
		policy = {
			state: readiness.value.state,
			ready: readiness.value.ready === true,
			reasons: (Array.isArray(readiness.value.reasons)
				? readiness.value.reasons
				: []
			)
				.filter(isRecord)
				.map((r) => String(r.detail ?? r.code ?? ""))
				.filter(Boolean)
				.slice(0, 5),
		};
	} else {
		omissions.push(
			"readiness policy evaluation (read failed; re-check `tedix work readiness` before admission)",
		);
	}

	const attemptRows =
		!attempts.error &&
		isRecord(attempts.value) &&
		Array.isArray(attempts.value.data)
			? attempts.value.data.filter(isRecord)
			: [];
	if (attempts.error)
		omissions.push(
			"attempt ledger (read failed; inspect `tedix work attempts` in the new session)",
		);
	const liveRow = attemptRows.find((row) =>
		["running", "waiting", "retrying"].includes(String(row.runtimeState)),
	);
	const liveAttempt: HandoffLiveAttempt | null = liveRow
		? {
				id: String(liveRow.id ?? ""),
				runtimeState: String(liveRow.runtimeState ?? ""),
				executor: `${String(liveRow.executorType ?? "?")}:${String(liveRow.executorId ?? "?")}`,
				session: String(
					liveRow.externalSessionKey ?? liveRow.executorSessionId ?? "",
				),
				expiresAt:
					typeof liveRow.expiresAt === "string" ? liveRow.expiresAt : null,
			}
		: null;

	const contract = isRecord(item.acceptanceContract)
		? item.acceptanceContract
		: {};
	const taskContract = isRecord(contract.taskContract)
		? contract.taskContract
		: undefined;
	const doneLooksLike =
		typeof contract.doneLooksLike === "string"
			? contract.doneLooksLike.trim()
			: "";
	const goal = {
		title: String(item.title ?? ""),
		doneLooksLike: truncate(doneLooksLike, HANDOFF_OUTCOME_LIMIT),
		outcomeComplete:
			doneLooksLike.length > 0 && doneLooksLike.length <= HANDOFF_OUTCOME_LIMIT,
	};
	if (!goal.outcomeComplete)
		omissions.push(
			"full accepted outcome (missing or truncated; read `tedix work context` before executing)",
		);

	const stringList = (value: unknown): string[] =>
		Array.isArray(value)
			? value.filter((v): v is string => typeof v === "string")
			: [];
	const constraints = [
		`kind=${String(item.workKind ?? "other")}`,
		`risk=${String(item.riskLevel ?? "medium")}`,
		`priority=${String(item.priority ?? "normal")}`,
		...(typeof item.workClass === "string" && item.workClass
			? [`class=${item.workClass}`]
			: []),
		...(typeof item.purposeExceptionExpiresAt === "string" &&
		item.purposeExceptionExpiresAt
			? [`purpose expires ${item.purposeExceptionExpiresAt}`]
			: []),
		...(typeof item.deadline === "string" && item.deadline
			? [`deadline=${item.deadline}`]
			: []),
		...(typeof item.dueDate === "string" && item.dueDate
			? [`due=${item.dueDate}`]
			: []),
		...(typeof item.startAt === "string" && item.startAt
			? [`not before=${item.startAt}`]
			: []),
		...(stringList(item.requiredCapabilities).length
			? [`capabilities=${stringList(item.requiredCapabilities).join(",")}`]
			: []),
		...(stringList(item.requiredAuthorities).length
			? [`authorities=${stringList(item.requiredAuthorities).join(",")}`]
			: []),
		...(taskContract
			? [
					`task contract: goal=${truncate(String(taskContract.goal ?? ""), 300)}; budget=${JSON.stringify(taskContract.budget ?? {})}; remainingDepth=${String(taskContract.remainingDepth ?? "?")}; errorAllowance=${String(taskContract.errorAllowance ?? "?")}; deadline=${String(taskContract.deadline ?? "?")}`,
				]
			: []),
	];

	const description =
		typeof item.description === "string" ? item.description.trim() : "";
	const plan = {
		text: truncate(description, HANDOFF_PLAN_LIMIT),
		truncated: description.length > HANDOFF_PLAN_LIMIT,
	};
	if (plan.truncated)
		omissions.push(`plan text beyond ${HANDOFF_PLAN_LIMIT} characters`);

	const comments = (Array.isArray(raw.comments) ? raw.comments : []).filter(
		isRecord,
	);
	const shown = comments.slice(-HANDOFF_HISTORY_ROWS);
	const history = shown.map((comment) => {
		const when =
			typeof comment.createdAt === "string"
				? ` (${comment.createdAt.slice(0, 16)})`
				: "";
		const body = String(comment.body ?? "")
			.replace(/\s+/g, " ")
			.trim();
		return `[${String(comment.eventType ?? "comment")}] ${truncate(body, HANDOFF_HISTORY_TEXT)}${when}`;
	});
	if (comments.length > shown.length)
		omissions.push(`${comments.length - shown.length} earlier comments`);
	const lastAttempt = attemptRows[0];
	if (
		lastAttempt &&
		typeof lastAttempt.summary === "string" &&
		lastAttempt.summary.trim()
	)
		history.push(
			`last attempt #${String(lastAttempt.attemptNumber ?? "?")} ${String(lastAttempt.runtimeState ?? "")}/${String(lastAttempt.outcome ?? "")}: ${truncate(lastAttempt.summary.trim().replace(/\s+/g, " "), HANDOFF_HISTORY_TEXT)}`,
		);
	if (history.length === 0) history.push("(none recorded)");

	const projections = (
		Array.isArray(raw.projections) ? raw.projections : []
	).filter(isRecord);
	const evidenceRows = (Array.isArray(raw.evidence) ? raw.evidence : []).filter(
		isRecord,
	);
	const evidence = [
		...projections.map(
			(p) =>
				`link ${String(p.provider ?? "?")}: ${String(p.externalUrl ?? p.externalId ?? "")}`,
		),
		...evidenceRows
			.filter((row) => typeof row.uri === "string" && row.uri)
			.slice(0, HANDOFF_EVIDENCE_ROWS)
			.map(
				(row) =>
					`${String(row.claimKey ?? "evidence")} (${String(row.kind ?? "?")}, ${String(row.disposition ?? "?")}): ${truncate(String(row.uri), HANDOFF_EVIDENCE_URI)}`,
			),
	];
	if (
		evidenceRows.filter((row) => typeof row.uri === "string" && row.uri)
			.length > HANDOFF_EVIDENCE_ROWS
	)
		omissions.push(`evidence rows beyond the newest ${HANDOFF_EVIDENCE_ROWS}`);

	const diff = (ctx.handoffLocalDiff ?? collectHandoffDiff)();
	if (!diff.available)
		omissions.push(
			"local working-tree diff (not a git checkout or git unavailable)",
		);
	if (diff.truncated)
		omissions.push(`diff detail beyond ${HANDOFF_DIFF_LIMIT} characters`);

	return {
		policy,
		liveAttempt,
		goal,
		constraints,
		plan,
		history,
		diff,
		evidence,
		included,
		omissions,
	};
}
