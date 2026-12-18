import { assignedExecutor } from "./lane-dispatch-assignment";
import type { DispatchItem } from "./lane-dispatch-projection";
import { executorName } from "./lane-routing";

/** Start of every skip reason for Work that waits on its owner's permission. */
export const OWNER_HOLD = "Needs the owner";

/**
 * Kinds of Work whose purpose is a step only the owner may allow, with the
 * owner's undo note. Risky steps inside other Work are gated where the tool
 * is called, not guessed from the task's words.
 */
const OWNER_KINDS: Partial<
	Record<
		string,
		{ cause: string; action: string; undo: string; oneWay: boolean }
	>
> = {
	finance: {
		cause: "it is a finance task, which can move money",
		action: "money",
		undo: "A refund or cancellation is a separate action and is not guaranteed.",
		oneWay: false,
	},
	outbound: {
		cause:
			"it is an outbound task, which contacts people outside the organization",
		action: "external_message",
		undo: "Sent messages cannot reliably be recalled.",
		oneWay: true,
	},
	legal: {
		cause: "it is a legal task, which can make a commitment",
		action: "legal",
		undo: "Ending a commitment requires a separate agreement or legal process.",
		oneWay: true,
	},
};

/**
 * Why Work waits for its owner, read only from fields a person set on it:
 * `metadata.needsOwner` (true or a short reason), a finance, outbound or
 * legal kind, or critical risk. Nothing is inferred from the description.
 */
export function ownerHold(
	item: Pick<DispatchItem, "workKind" | "metadata"> & {
		riskLevel?: DispatchItem["riskLevel"];
	},
):
	| { cause: string; action?: string; undo?: string; oneWay?: boolean }
	| undefined {
	const flag = item.metadata?.needsOwner;
	if (typeof flag === "string" && flag.trim())
		return { cause: `its creator marked it: ${flag.trim().slice(0, 200)}` };
	if (flag === true)
		return { cause: "its creator marked it as needing the owner" };
	const kind = item.workKind ? OWNER_KINDS[item.workKind] : undefined;
	if (kind) return kind;
	if (item.riskLevel === "critical") return { cause: "its risk is critical" };
}

function shortTitle(title: string, room: number) {
	const text = title.replace(/\s+/g, " ").trim();
	return text.length > room ? `${text.slice(0, room - 1)}…` : text;
}

/**
 * The one OS request a lane raises when it skips Work for a missing owner
 * delegation. Its Allow posts the owner's version-specific Delegation comment
 * through the `delegate_work` card effect; the lane itself never adds it or
 * changes the owner. The server keeps one card per Work version and person
 * and retires it when the Work finishes or changes.
 */
export function laneDelegationRequest(
	item: Pick<
		DispatchItem,
		| "id"
		| "title"
		| "version"
		| "workKind"
		| "metadata"
		| "accountableOwnerType"
		| "accountableOwnerId"
	> & { riskLevel?: DispatchItem["riskLevel"] },
	reason: string,
	operatorUserId: string | undefined,
):
	| {
			workItemId: string;
			kind: "question" | "input";
			subject: string;
			prompt: string;
			reason: string;
			notificationReason: "blocked_approval";
			requestedFrom: { type: "user"; id: string };
			metadata: Record<string, unknown>;
	  }
	| undefined {
	const hold = reason.startsWith(OWNER_HOLD) ? ownerHold(item) : undefined;
	if (!hold) return;
	const executor = String(assignedExecutor(item) ?? "");
	const agent = executorName(executor);
	const owner =
		item.accountableOwnerType === "user" && item.accountableOwnerId
			? item.accountableOwnerId
			: undefined;
	const target = owner ?? operatorUserId;
	if (!target) return;
	const laneBlocker = {
		kind: owner ? "owner_delegation" : "accountable_owner",
		executor,
		workVersion: item.version,
		cause: hold.cause,
		...(hold.action ? { matchedActions: [{ action: hold.action }] } : {}),
	};
	if (!owner) {
		const title = shortTitle(item.title, 120);
		return {
			workItemId: item.id,
			kind: "input",
			subject: `Choose an accountable owner for "${title}"`,
			prompt: `${agent} paused "${title}" because ${hold.cause}, and the task has no person who can allow that. An organization owner or admin can make a person the task's accountable owner; that person then gets a card to allow or refuse it.`,
			reason:
				"Only a person can become the accountable owner who allows this step.",
			notificationReason: "blocked_approval",
			requestedFrom: { type: "user", id: target },
			metadata: { source: "lane-dispatch-blocker", laneBlocker },
		};
	}
	const title = shortTitle(item.title, 200);
	const ask = `Allow ${agent} to proceed?`;
	const undo = hold.undo ?? "An undo path has not been verified.";
	const scope = `${agent} may do what this task describes, and nothing beyond it.`;
	const whyNow = `${agent} paused this task because ${hold.cause}. It waits until you answer.`;
	const allow = `Posts your permission on the task; ${agent} starts on its next check.`;
	const story = `${agent} needs your permission for “${title}”.`;
	return {
		workItemId: item.id,
		kind: "question",
		subject: ask,
		prompt: `${story}\n\n${whyNow}\n\nAllow: ${allow}\nNo: nothing is posted and the task keeps waiting.\nLater: the card stays and the task waits.\n\nPermission text: ${scope}\n\nUndo: ${undo}`,
		reason: "Only the task's accountable owner can allow this step.",
		notificationReason: "blocked_approval",
		requestedFrom: { type: "user", id: target },
		metadata: {
			source: "lane-dispatch-blocker",
			laneBlocker,
			decisionDeck: {
				version: 1,
				kind: "approval",
				classId: "lane-delegation",
				proposal: `Let ${agent} work on “${title}”? ${whyNow}`,
				whyNow,
				recommendation:
					"Read the task before allowing; accepting a task does not by itself give this permission.",
				preview: { body: scope },
				reversibility: hold.oneWay ? "one_way" : "unknown",
				tasteOrStrategy: false,
				protectedEffects: [],
				blastRadius: `Only this task; ${agent} may do what it describes.`,
				confidence: null,
				costOfWaiting: "The task waits; no agent works on it.",
				reasoning: `The runner holds this task until its accountable owner allows it, because ${hold.cause}. Undo: ${undo}`,
				options: [
					{
						id: "allow",
						label: "Allow",
						intent: "approve",
						consequence: allow,
						cost: `${agent} may do what the task describes.`,
						effect: {
							kind: "delegate_work",
							workItemId: item.id,
							executor,
							workVersion: item.version,
						},
					},
					{
						id: "no",
						label: "No",
						intent: "reject",
						consequence: "Nothing is posted; the task keeps waiting.",
						cost: "No agent works on this task until it changes.",
					},
					{
						id: "later",
						label: "Later",
						intent: "later",
						consequence: "Keeps this card; the task waits.",
						cost: "The task waits meanwhile.",
					},
				],
			},
			cardPresentation: {
				version: 2,
				title: ask,
				body: allow.slice(0, 120),
				story,
				whyMe: "You own this task.",
				stakes: hold.oneWay
					? "Some effects cannot be undone."
					: "Undo path unverified.",
				recommendation: "Read the task before allowing.",
				effectStatus: "known",
			},
		},
	};
}

/**
 * The one request a runner raises when it stops starting a Work revision
 * until a person changes the Work. It carries the lane-blocker source, so the
 * server keeps one per Work version and person and retires it when the Work
 * changes or finishes.
 */
export function laneHoldRequest(
	item: Pick<
		DispatchItem,
		| "id"
		| "title"
		| "version"
		| "metadata"
		| "accountableOwnerType"
		| "accountableOwnerId"
	>,
	hold: { reason: string; note?: string },
	operatorUserId: string | undefined,
) {
	const target =
		item.accountableOwnerType === "user" && item.accountableOwnerId
			? item.accountableOwnerId
			: operatorUserId;
	if (!target) return;
	const executor = String(assignedExecutor(item) ?? "");
	const agent = executorName(executor);
	const title = shortTitle(item.title, 120);
	return {
		workItemId: item.id,
		kind: "input" as const,
		subject: `What should happen with "${title}"?`,
		prompt: `${agent} stopped working on "${title}". ${hold.reason}${hold.note ? `\n\nLast note from the runner: ${hold.note}` : ""}\n\nThe task stays accepted. Edit it to try again, or cancel it. This request closes when the task changes.`,
		reason: "No agent works on this task until a person changes it.",
		notificationReason: "failure" as const,
		requestedFrom: { type: "user" as const, id: target },
		metadata: {
			source: "lane-dispatch-blocker",
			laneBlocker: {
				kind: "execution_hold",
				executor,
				workVersion: item.version,
			},
		},
	};
}
