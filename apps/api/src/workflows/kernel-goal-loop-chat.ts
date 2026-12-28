import type { WorkflowStep } from "cloudflare:workers";
import type { KernelPricingEvidence } from "@tedix/api-contract/schemas/cost-provenance";
import type { WorkspaceRuntimeRpc } from "@tedix/db/queries/durable-sqlite/workspace-runtime-rpc";
import { chatWorkspaceId } from "../rpc/routers/kernel/conversation-ids";
import type { GoalLoopSettledTurn } from "../rpc/routers/kernel/goal-loop";
import { openPersonChat, runPersonChatTurn } from "../services/person-chat";
import { requireWorkspaceRuntime } from "../services/workspace-runtime";

const POLL_INTERVAL = "10 seconds";
/** ~15 minutes per turn, like a goal's Home turns. */
const MAX_POLL_ATTEMPTS = 90;
const retried = {
	retries: { limit: 3, delay: "5 seconds" },
	timeout: "1 minute",
} as const;

type SavedTurn = Awaited<ReturnType<WorkspaceRuntimeRpc["readTurn"]>>;

const runStatuses = {
	running: "unsettled",
	finished: "completed",
	failed: "failed",
	cancelled: "canceled",
	waiting: "requires_approval",
} as const satisfies Record<NonNullable<SavedTurn>["status"], string>;

/** Opens the chat a person's goal runs in. The goal's own id names it. */
export function openGoalChat(
	step: WorkflowStep,
	env: CloudflareEnv,
	goal: {
		organizationId: string;
		workspaceId: string;
		userId: string;
		chatId: string;
		content: string;
		condition: string;
	},
): Promise<string> {
	return step.do("open-goal-chat", retried, () =>
		openPersonChat(env, {
			organizationId: goal.organizationId,
			workspaceId: goal.workspaceId,
			chatId: goal.chatId,
			personId: goal.userId,
			tediId: null,
			title: goal.content,
			text: goal.content,
			reply: `I’ll work on this here until this is true: ${goal.condition}`,
		}),
	);
}

/** What a finished chat turn means to the goal: its answer and its price. */
export function settledChatTurn(
	turnId: string,
	turn: SavedTurn,
): GoalLoopSettledTurn {
	const costUsd = turn?.usage ? (turn.usage.costUsd ?? null) : 0;
	const pricing: KernelPricingEvidence = {
		knownSubtotalUsd: costUsd ?? 0,
		attemptCount: turn?.usage ? 1 : 0,
		pricedAttemptCount: turn?.usage && costUsd !== null ? 1 : 0,
		costCompleteness: !turn?.usage
			? "no_usage"
			: costUsd === null
				? "unknown"
				: "complete",
		reason: costUsd === null ? "The chat reply has no price" : null,
		executionId: null,
		rateVersionId: null,
	};
	return {
		runId: turnId,
		status: turn ? runStatuses[turn.status] : "unsettled",
		routeKind: "workspace_chat",
		costUsd,
		pricing,
		answer: turn?.text ?? "",
	};
}

/** One goal turn as a reply of the workspace agent in the person's chat. */
export function goalChatTurn(
	step: WorkflowStep,
	env: CloudflareEnv,
	goal: { organizationId: string; conversationId: string; instanceId: string },
) {
	const { organizationId } = goal;
	let { conversationId } = goal;
	return async (
		turn: number,
		content: string,
	): Promise<GoalLoopSettledTurn> => {
		const turnId = `goal:${goal.instanceId}:${turn}`;
		const submit = (attempt: number) =>
			step.do(`goal-turn-${turn}-chat-submit-${attempt}`, retried, () =>
				runPersonChatTurn(env, {
					organizationId,
					conversationId,
					turnId,
					tediId: null,
					text: content,
					displayText: `Goal, round ${turn}`,
				}),
			);
		let attempt = 0;
		let sent = await submit(attempt);
		// The person may be talking in the chat; the goal waits for its turn.
		while (sent.status === "busy" && attempt < MAX_POLL_ATTEMPTS) {
			attempt += 1;
			await step.sleep(`goal-turn-${turn}-chat-busy-${attempt}`, POLL_INTERVAL);
			sent = await submit(attempt);
		}
		if (sent.status !== "started")
			throw new Error(
				sent.status === "gone"
					? "The goal stopped: its chat was deleted, or its person can no longer open it"
					: "The goal stopped: its chat stayed busy",
			);
		conversationId = sent.conversationId;
		const scope = {
			organizationId,
			workspaceId: chatWorkspaceId(conversationId)!,
		};
		const read = (name: string) =>
			step.do(`goal-turn-${turn}-chat-${name}`, retried, () =>
				requireWorkspaceRuntime(env).readTurn(scope, turnId),
			);
		let saved = await read("read-0");
		for (
			let poll = 1;
			saved?.status === "running" && poll <= MAX_POLL_ATTEMPTS;
			poll++
		) {
			await step.sleep(`goal-turn-${turn}-chat-wait-${poll}`, POLL_INTERVAL);
			saved = await read(`read-${poll}`);
		}
		if (saved?.status === "running") {
			// A reply nobody waits for must not keep spending.
			await step.do(`goal-turn-${turn}-chat-cancel`, retried, () =>
				requireWorkspaceRuntime(env).cancelTurn(scope, turnId),
			);
			saved = await read("read-canceled");
		}
		return settledChatTurn(turnId, saved);
	};
}
