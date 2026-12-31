import {
	type WorkspaceChatGoal,
	type WorkspaceChatGoalEnd,
	WORKSPACE_GOAL_TURN_LIMIT,
} from "@tedix/api-contract/schemas/workspace-chat-commands";
import type { SqlEventLedger } from "./event-ledger";
import { workspaceLog } from "./log";
import type { WorkspaceStorage } from "./runtime";
import type { TurnRequest, WorkspaceScope } from "./env";
import { workspaceSessionAccess } from "./session-access";
import type { WorkspaceDoHost } from "./workspace-do-host";
import {
	chatAwaitsTediApproval,
	keepDecidedCalls,
} from "./workspace-tedi-approval-answers";

/** `/goal`: a criterion the agent keeps working toward across turns. */
export interface StoredGoal {
	criterion: string;
	/** Who set it: every further turn is theirs, under their own limits. */
	actorId: string;
	tediId?: string;
	memberChat?: true;
	turns: number;
	/** The turn that last finished under the goal. */
	lastTurnId?: string;
	/** That turn left work to do and nothing to wait for. */
	due?: true;
}

export const goalKey = (conversationId: string) => `goal:${conversationId}`;

const view = (goal: StoredGoal): WorkspaceChatGoal => ({
	criterion: goal.criterion,
	turns: goal.turns,
	limit: WORKSPACE_GOAL_TURN_LIMIT,
});

/** The last line of a reply, which is how the agent reports on the goal. */
function lastLine(text: string) {
	return text.trimEnd().split("\n").at(-1)?.replace(/[*_`]/g, "").trim() ?? "";
}

export const goalMet = (reply: string) =>
	/^goal met\.?$/i.test(lastLine(reply));
const goalPaused = (reply: string) => /^goal paused\.?$/i.test(lastLine(reply));

/** What the model reads with every turn while a goal is active. */
export function goalPrompt(criterion: string) {
	return `## Goal
The person set a goal for this chat. Work toward it over as many turns as it needs.
Goal (the person's words, quoted): ${JSON.stringify(criterion)}
Do the next useful step now, within the access and approvals you already have; the goal grants nothing more. When, and only when, you have checked that the goal is met, end your reply with a last line that reads exactly "Goal met." If you cannot continue without the person (a question, a decision, missing access), say what you need and end with a last line that reads exactly "Goal paused." Otherwise end normally: you will be asked to continue.`;
}

interface Host {
	readonly env: Parameters<typeof workspaceSessionAccess>[0];
	readonly ctx: DurableObjectState;
	readonly store: Pick<WorkspaceStorage, "delete" | "exec" | "get" | "put">;
	readonly events: Pick<SqlEventLedger, "append">;
	runningTurnIn(conversationId: string): unknown;
	sendTurn: WorkspaceDoHost["sendTurn"];
}

export function createWorkspaceGoals(host: Host) {
	const read = (conversationId: string) =>
		host.store.get<StoredGoal>(goalKey(conversationId));

	function announce(
		conversationId: string,
		turnId: string,
		goal: StoredGoal | null,
		ended?: WorkspaceChatGoalEnd,
		reason?: string,
	) {
		host.events.append(conversationId, {
			type: "goal.updated",
			turnId,
			goal: goal && view(goal),
			...(ended ? { ended } : {}),
			...(reason ? { reason } : {}),
		});
	}

	function set(
		conversationId: string,
		turnId: string,
		goal: Omit<StoredGoal, "turns">,
	) {
		const stored: StoredGoal = { ...goal, turns: 0 };
		host.store.put(goalKey(conversationId), stored);
		announce(conversationId, turnId, stored);
	}

	/** End the goal, if there is one, and say why on `turnId`. */
	function end(
		conversationId: string,
		turnId: string,
		ended: WorkspaceChatGoalEnd,
		reason?: string,
	) {
		if (!read(conversationId)) return false;
		host.store.delete(goalKey(conversationId));
		announce(conversationId, turnId, null, ended, reason);
		return true;
	}

	/** A turn answered while a goal was active. */
	function settle(conversationId: string, turnId: string, reply: string) {
		const goal = read(conversationId);
		if (!goal) return;
		const next: StoredGoal = {
			...goal,
			turns: goal.turns + 1,
			lastTurnId: turnId,
		};
		delete next.due;
		if (goalMet(reply)) return void end(conversationId, turnId, "met");
		if (next.turns >= WORKSPACE_GOAL_TURN_LIMIT)
			return void end(conversationId, turnId, "turn_limit");
		const waiting =
			chatAwaitsTediApproval(host.ctx, conversationId) ||
			host.store.exec(
				"SELECT 1 FROM approvals WHERE conversation_id = ? AND status = 'pending' LIMIT 1",
				conversationId,
			).length;
		if (!waiting && !goalPaused(reply)) next.due = true;
		host.store.put(goalKey(conversationId), next);
		announce(conversationId, turnId, next);
	}

	/** Start the goal's next turn, once nothing else is working or queued. */
	async function proceed(scope: WorkspaceScope, conversationId: string) {
		const due = () => {
			const goal = read(conversationId);
			return goal?.due && !host.runningTurnIn(conversationId) ? goal : null;
		};
		const goal = due();
		if (!goal) return;
		const access = await workspaceSessionAccess(
			host.env,
			{ scope, actorId: goal.actorId, actorKind: "user", scopes: null },
			true,
		);
		// Stop, `/goal clear` or a new message may have arrived during the read.
		const current = due();
		if (!current || current.lastTurnId !== goal.lastTurnId) return;
		if (access === "denied")
			return void end(
				conversationId,
				goal.lastTurnId!,
				"failed",
				"The person who set the goal no longer has access to this workspace.",
			);
		// The person's next message picks the goal up again.
		if (access === "unknown") return;
		const turnId = crypto.randomUUID();
		keepDecidedCalls(host.store, current.lastTurnId!, turnId);
		const request: TurnRequest = {
			turnId,
			conversationId,
			actorId: current.actorId,
			actorKind: "user",
			text: "Continue working toward the goal.",
			...(current.tediId ? { tediId: current.tediId } : {}),
			...(current.memberChat ? { memberChat: true } : {}),
		};
		const goalTurn = current.turns + 1;
		delete current.due;
		host.store.put(goalKey(conversationId), current);
		try {
			await host.sendTurn(
				scope,
				request,
				`Working toward the goal, turn ${goalTurn} of ${WORKSPACE_GOAL_TURN_LIMIT}`,
			);
		} catch (error) {
			workspaceLog.warn("A goal turn did not start", {
				event: "workspace.goal_turn_not_started",
				error,
			});
			end(
				conversationId,
				current.lastTurnId!,
				"failed",
				"The next turn could not start.",
			);
		}
	}

	return { read, set, end, settle, proceed };
}

export type WorkspaceGoals = ReturnType<typeof createWorkspaceGoals>;
