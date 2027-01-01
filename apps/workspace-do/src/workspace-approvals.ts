import type { InvokeBinding, TurnPolicy } from "./workspace-binding-call";
import type {
	createWorkspaceMessageQueue,
	DecisionNote,
} from "./workspace-message-queue";
import type { TurnRow, ApprovalRow } from "./workspace-chat-rows";
import type { ApprovalResult } from "./workspace-rpc";
import type {
	WorkspaceFileActionResult,
	WorkspaceFileState,
} from "@tedix/api-contract/schemas/workspace-file-action";
import { folderChangeOf } from "./bindings/folder";
import { isWorkspaceFileAction } from "./file-actions";
import type {
	WorkspaceChatChange,
	WorkspaceChatOutputChange,
} from "@tedix/api-contract/schemas/workspace-chat-change";
import { trackWorkspaceWaitUntil, withWorkspaceCoreStore } from "./core-store";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import type { SqlComplianceAdapter } from "./adapters";
import { isChatSchedulerChange } from "./approval-modes";
import type {
	StagedChanges,
	StagedOutputState,
	StagedRow,
} from "./staged-change-store";
import { decidedWords } from "./document-suggestions";
import type { AccountService } from "./accounts";
import { type MachineService, workspaceMachine } from "./machine";
import { CommandRules, commandRuleScope } from "./command-rules";
import {
	boundedEventText,
	boundedEventInput,
	type SqlEventLedger,
} from "./event-ledger";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { WorkspaceStorage } from "./runtime";
import { createWorkspaceApprovalStore } from "./workspace-approval-store";
import type { StagedReady } from "./workspace-staged-ready";
import { workspaceLog } from "./log";
import { commandFollowupOwnsApproval } from "./workspace-command-summary";
import { readQueuedRequest } from "./workspace-message-queue-rows";
import { unknownActionResult as unknownResult } from "./call-failure";
import type { createBindingJournal } from "./workspace-binding-journal";
import {
	piApprovalKey,
	wakeParkedPiTurn,
	type PiApprovalWait,
	type PiApprovalRegistration,
} from "./workspace-pi-alarm";

/** How long a script waits for a decision before the turn goes on without it. */
const SCRIPT_WAIT_MS = 24 * 60 * 60 * 1000;

/** Gates that run something on the sender's computer. */
const MACHINE_RESOURCES = new Set([
	"machine_read",
	"machine_write",
	"machine_command_read",
]);

/**
 * The file an approved write saved, read from the write's result, so the
 * chat can take the change back later. Revision 1 means the write created it.
 */
function changedOutput(value: unknown): WorkspaceChatOutputChange | null {
	if (!value || typeof value !== "object") return null;
	const { id, revision, revisionId, kind, title } = value as Record<
		string,
		unknown
	>;
	if (typeof id !== "string" || typeof kind !== "string") return null;
	if (typeof revision !== "number" || !Number.isInteger(revision)) return null;
	return {
		outputId: id,
		revision,
		...(typeof revisionId === "string" ? { revisionId } : {}),
		...(typeof title === "string" ? { title: title.slice(0, 120) } : {}),
	};
}

/**
 * A refusal when an approved file write returned the revision it was based on:
 * the content was already there, so no new version was saved.
 */
function unsavedRevision(
	args: unknown[],
	outcome: { ok: true; value: unknown } | { ok: false; error: string },
): { ok: false; error: string } | null {
	if (!outcome.ok) return null;
	const expected = (args[0] as { expectedRevision?: unknown } | undefined)
		?.expectedRevision;
	const changed = changedOutput(outcome.value);
	if (typeof expected !== "number" || !changed || changed.revision > expected)
		return null;
	return {
		ok: false,
		error: `Nothing was saved: the file is still at revision ${changed.revision} because it already holds this content.`,
	};
}

/** The app an approved `env.apps.create` saved, read from its result. */
function createdApp(value: unknown): { appId: string; name: string } | null {
	if (!value || typeof value !== "object") return null;
	const { id, name } = value as Record<string, unknown>;
	if (typeof id !== "string" || typeof name !== "string") return null;
	return { appId: id, name: name.slice(0, 120) };
}

function appliedChange(
	approval: ApprovalRow,
	args: unknown[],
	value: unknown,
	before?: WorkspaceFileState,
): WorkspaceChatChange | undefined {
	const { binding, method } = approval;
	if (isWorkspaceFileAction(binding, method)) {
		const action = value as WorkspaceFileActionResult | null;
		if (action?.item && !action.download)
			return {
				kind: "file_action",
				item: action.item,
				before,
				target:
					binding === "apps"
						? "app"
						: binding === "outputs"
							? "output"
							: "other",
			};
	}
	if (binding === "work" && value && typeof value === "object") {
		const result = value as Record<string, unknown>;
		const input = args[0] as { workItemId?: unknown } | null;
		const workItemId =
			result.workItemId ??
			input?.workItemId ??
			(method === "create" ? result.id : undefined);
		if (typeof workItemId === "string")
			return {
				kind: "work",
				workItemId,
				...(typeof result.title === "string"
					? { title: result.title.slice(0, 120) }
					: {}),
				before:
					method === "create"
						? "Task did not exist"
						: method === "accept"
							? "Proposed"
							: undefined,
				after:
					method === "comment"
						? "Comment added"
						: typeof result.disposition === "string"
							? result.disposition
							: undefined,
			};
	}
	if (approval.action_class === "always" || approval.action_class === "outside")
		return { kind: "outside" };
	return undefined;
}

interface Host {
	bindScope(scope: WorkspaceScope): void;
	turn(turnId: string): TurnRow | undefined;
	readonly store: WorkspaceStorage;
	readonly env: WorkspaceEnv;
	readonly ctx: DurableObjectState;
	readonly deciding: Map<string, Promise<void>>;
	readonly staged: StagedChanges;
	readonly queue: Pick<
		ReturnType<typeof createWorkspaceMessageQueue>,
		| "createOrigins"
		| "continueCreateOrigins"
		| "queueDecisionNote"
		| "sendDecisionNotes"
		| "queuedMessages"
	>;
	readonly stagedReceipts: Map<string, Map<string, string>>;
	readonly compliance: SqlComplianceAdapter;
	readonly events: SqlEventLedger;
	expireStaged(conversationId: string): void;
	learnDecidedTurn(scope: WorkspaceScope, turnId: string): Promise<void>;
	stagedReady(
		scope: WorkspaceScope,
		approval: ApprovalRow,
		staged: StagedRow,
	): Promise<StagedReady | { wait: string }>;
	/** A rejected change leaves the document it stands in as suggestions. */
	withdrawSuggestions(
		scope: WorkspaceScope,
		approval: ApprovalRow,
		staged: StagedRow,
	): Promise<void>;
	machineService(): MachineService;
	accountService(): AccountService;
	runningTurnIn(conversationId: string): TurnRow | undefined;
	turnPolicy(scope: WorkspaceScope, turnId: string): Promise<TurnPolicy>;
	invokeBinding: InvokeBinding;
	readonly journal: Pick<
		ReturnType<typeof createBindingJournal>,
		"answerHeld" | "openApprovals" | "releaseHeld"
	>;
}

export function createWorkspaceApprovals(host: Host) {
	const approvals = createWorkspaceApprovalStore(host.store);

	/**
	 * Hand a decision to the script that waits at this call. Answers whether
	 * the turn goes on by itself, so nobody has to tell it.
	 */
	function answerScript(
		approval: ApprovalRow,
		reply: Awaited<ReturnType<InvokeBinding>>,
	) {
		const turnId = host.journal.answerHeld(approval.approval_id, reply);
		if (!turnId || host.turn(turnId)?.status !== "running") return false;
		const wait = host.store.get<PiApprovalRegistration>(piApprovalKey(turnId));
		// Not parked yet: the script reads the answer when it gets there.
		if (wait?.pending)
			wakeParkedPiTurn(host.ctx, approval.conversation_id, turnId, wait);
		return true;
	}

	/** Whether a paused script goes on now, or waits for a decision. */
	function scriptProgress(
		turn: TurnRow,
		wait: Omit<PiApprovalWait, "approvalId">,
		script: { operationId: string; approvalIds: string[]; since: number },
	) {
		const { turn_id: turnId } = turn;
		const waiting = host.journal
			.openApprovals(turnId, script.operationId)
			.filter(({ approval_id: approvalId, status }) => {
				if (status !== "held") return false;
				const decided = approvals.status(approvalId);
				if (decided === "pending" || decided === "sending") return true;
				// Decided before the journal knew that a script waits for it.
				host.journal.answerHeld(approvalId, {
					ok: false,
					error: `The approval finished as ${decided ?? "missing"} before this script paused, so its result is not known here. Read the current state; do not retry it automatically.`,
				});
				return false;
			})
			.map(({ approval_id }) => approval_id);
		const goesOn =
			!waiting.length ||
			script.approvalIds.some((id) => !waiting.includes(id)) ||
			Date.now() - script.since > SCRIPT_WAIT_MS ||
			// A message sent meanwhile must not wait for the decision.
			host.queue
				.queuedMessages(turn.conversation_id)
				.some(
					(message) => readQueuedRequest(message).input.delivery !== "queue",
				);
		const key = piApprovalKey(turnId);
		if (goesOn) {
			// Nothing was decided: the calls answer that they still wait, so the
			// script ends or does something else, and the cards stay open.
			if (script.approvalIds.every((id) => waiting.includes(id)))
				host.journal.releaseHeld(turnId, script.operationId);
			const registration = host.store.get<PiApprovalRegistration>(key);
			if (registration)
				host.store.put<PiApprovalRegistration>(key, {
					...registration,
					pending: false,
					resumedAt: Date.now(),
				});
			return { pending: false as const };
		}
		host.store.put<PiApprovalRegistration>(key, {
			...wait,
			approvalId: waiting[0]!,
			pending: true,
		});
		return { pending: true as const };
	}

	function notifyPiApproval(approval: ApprovalRow) {
		const running = host.runningTurnIn(approval.conversation_id);
		if (!running) return false;
		const wait = host.store.get<PiApprovalWait>(piApprovalKey(running.turn_id));
		if (wait?.approvalId !== approval.approval_id) return false;
		wakeParkedPiTurn(host.ctx, approval.conversation_id, running.turn_id, wait);
		return true;
	}

	function piApprovalProgress(
		turn: TurnRow,
		wait: PiApprovalWait,
		reply: string,
	) {
		const approval = approvals.findInConversation(
			wait.approvalId,
			turn.conversation_id,
		);
		const staged = approval && host.staged.get(approval.approval_id);
		const origin = approval && host.turn(approval.turn_id);
		if (
			!approval ||
			!staged ||
			origin?.actor_id !== turn.actor_id ||
			origin.tedi_id !== turn.tedi_id
		)
			return { error: "No staged approval for this sender and conversation." };
		const key = piApprovalKey(turn.turn_id);
		const registration = host.store.get<PiApprovalRegistration>(key);
		if (approval.status === "pending" || approval.status === "sending") {
			// A message sent meanwhile must not wait for the decision: end this
			// turn, so the message gets the next one.
			const yields =
				(registration?.taskId === wait.taskId &&
					registration.yieldedReply !== undefined) ||
				host.queue.queuedMessages(turn.conversation_id).length > 0;
			host.ctx.storage.transactionSync(() => {
				host.store.put(key, {
					...wait,
					pending: !yields,
					...(yields ? { resumedAt: Date.now() } : {}),
					...(yields ? { yieldedReply: reply } : {}),
				});
				if (registration?.taskId !== wait.taskId)
					host.events.append(turn.conversation_id, {
						type: "assistant.delta",
						turnId: turn.turn_id,
						messageId: turn.turn_id,
						text: boundedEventText(reply),
					});
			});
			return yields ? { pending: false, yields } : { pending: true };
		}
		// The rest of this turn continues the request that staged the change.
		host.queue.continueCreateOrigins(turn.turn_id, approval.turn_id);
		if (registration?.taskId === wait.taskId)
			host.store.put(key, {
				...wait,
				pending: false,
				resumedAt: Date.now(),
			});
		const settled = decidedWords(
			(JSON.parse(staged.state) as StagedOutputState).decided,
		);
		if (approval.status === "applied" && settled)
			return {
				text: `The person decided the staged change in the document. ${settled}`,
			};
		if (approval.status === "applied")
			return {
				text: `Approved. The staged change was applied.${staged.result_id ? ` Saved output ID: ${staged.result_id}.` : ""}`,
			};
		if (approval.status === "unknown") return { text: unknownResult };
		return {
			text: `The approval finished as ${approval.status}. The change did not apply. Do not retry it automatically.`,
		};
	}

	function recordUnknown(approval: ApprovalRow) {
		const approvalId = approval.approval_id;
		approvals.recordExecution(approvalId, "unknown");
		host.compliance.consumeApproval(approvalId);
		approvals.clearWaitingTurn(approvalId);
		approvals.saveReceipt(approvalId, { applied: false });
		host.events.append(approval.conversation_id, {
			type: "approval.executed",
			approvalId,
			status: "unknown",
			error: unknownResult,
		});
		const continues = answerScript(approval, {
			ok: false,
			unknown: true,
			error: unknownResult,
		});
		return {
			applied: false,
			continues,
			unknown: true as const,
			summary: `Approved ${approval.binding}.${approval.method}: ${unknownResult}`,
			outcome: {
				ok: false as const,
				unknown: true as const,
				error: unknownResult,
			},
		};
	}

	function recoverInterrupted() {
		for (const approval of approvals.interrupted()) {
			const result = recordUnknown(approval);
			if (result.continues || notifyPiApproval(approval)) continue;
			host.queue.queueDecisionNote(approval.conversation_id, {
				by: approval.decided_by ?? approval.actor_id,
				tediId: approval.tedi_id,
				originTurnIds: host.queue.createOrigins(approval.turn_id),
				text: result.summary,
				displayText: unknownResult,
			});
		}
	}

	/**
	 * A person decides a held write. On approve the same call runs again with
	 * the receipt, lands as a second change record, and the turn continues so
	 * the model can finish its answer; on deny the hold is recorded and the
	 * conversation moves on.
	 */
	async function decideApproval(
		scope: WorkspaceScope,
		input: {
			approvalId: string;
			decision: "approve" | "deny";
			by: string;
			note?: string;
			/** Also approve what this turn asks for of the same kind, now and later. */
			likeThis?: boolean;
		},
	): Promise<ApprovalResult> {
		host.bindScope(scope);
		const alike =
			input.likeThis && input.decision === "approve"
				? approveAllLike(input.approvalId, input.by)
				: [];
		return (
			await decideApprovals(scope, {
				approvalIds: [input.approvalId, ...alike],
				decision: input.decision,
				by: input.by,
				...(input.note ? { note: input.note } : {}),
			})
		)[0]!;
	}

	/** Only the person whose computer it is decides what runs on it. */
	function mayDecide(approval: ApprovalRow, by: string) {
		return (
			!MACHINE_RESOURCES.has(approval.resource) ||
			host.turn(approval.turn_id)?.actor_id === by
		);
	}

	/**
	 * "Approve all like this": the same gate and kind of action in the same
	 * turn. Records it for the rest of that turn while it runs and returns the
	 * other requests of that kind still waiting in it. Never across turns, and
	 * never for what Tedix always asks for.
	 */
	function approveAllLike(approvalId: string, by: string): string[] {
		const approval = approvals.find(approvalId);
		if (
			!approval?.action_class ||
			approval.action_class === "always" ||
			!mayDecide(approval, by)
		)
			return [];
		if (host.turn(approval.turn_id)?.status === "running")
			approvals.rememberKindForTurn(approval);
		return approvals.pendingLike(approval);
	}

	/**
	 * Decide several held writes together, one at a time in the order given;
	 * they may come from different conversations. The run stops at the first
	 * change that fails to apply, or at a request someone decided the other
	 * way, and leaves the rest waiting: a later change may build on the one
	 * that did not land. Held calls, staged changes that unblock the agent's
	 * plan and staged changes that failed continue in one turn per
	 * conversation.
	 */
	async function decideApprovals(
		scope: WorkspaceScope,
		input: {
			approvalIds: string[];
			decision: "approve" | "deny";
			by: string;
			note?: string;
			alwaysAllow?: true;
		},
	): Promise<ApprovalResult[]> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(scope);
			const results: ApprovalResult[] = [];
			const approve = input.decision === "approve";
			const rows = input.approvalIds.map((approvalId) => {
				const approval = approvals.find(approvalId);
				if (!approval) throw new Error("Unknown approval");
				host.expireStaged(approval.conversation_id);
				if (!mayDecide(approval, input.by))
					throw new Error(
						"Not decided: only the person who sent the message can approve using their computer.",
					);
				return approval;
			});
			/** What this run decided, by conversation, in the order it happened. */
			const decided = new Map<
				string,
				{
					first: ApprovalRow;
					settled: Array<{
						index: number;
						approvalId: string;
						originTurnIds: string[];
						applied: boolean;
					}>;
					summaries: string[];
					/** The accepted staged change that could not be applied. */
					failedChange?: string;
				}
			>();
			let stopped = false;
			for (const [index, approval] of rows.entries()) {
				if (stopped) {
					results.push({ applied: false, left: true });
					continue;
				}
				const approvalId = approval.approval_id;
				// The rows above were read before the first change was applied, and
				// applying one lets other calls in. So each request is taken here,
				// just before it is applied, and only if it is still waiting.
				const outcome = await settleApproval(scope, approval, input);
				if (!outcome) {
					// Someone else decided it, or is still applying it: wait for that
					// to land and report what it was.
					await host.deciding.get(approvalId);
					const status = approvals.status(approvalId);
					if (status === "unknown" || status === "sending") {
						stopped = true;
						results.push({
							...approvals.receipt(approvalId),
							applied: false,
							alreadyDecided: true,
							stopped: { reason: "unknown", error: unknownResult },
						});
						continue;
					}
					const otherwise = approve ? status === "denied" : status !== "denied";
					stopped = otherwise;
					results.push({
						...(approvals.receipt(approvalId) ?? {
							applied: status === "applied",
						}),
						alreadyDecided: true,
						...(otherwise
							? { stopped: { reason: "decided_otherwise" as const } }
							: {}),
					});
					continue;
				}
				if (outcome.refusal) {
					stopped = true;
					results.push({
						applied: false,
						stopped: { reason: "failed", error: outcome.refusal },
					});
					continue;
				}
				const staged = host.staged.get(approvalId);
				const waitingTurnId = staged
					? approvals.waitingTurn(approvalId)
					: undefined;
				if (waitingTurnId) approvals.clearWaitingTurn(approvalId);
				// The person said yes and it did not work: the agent hears why and
				// can put it right, so the person is not left with the error.
				const failedChange =
					staged && approve && !outcome.applied && !outcome.unknown
						? staged.title
						: undefined;
				const value = outcome.outcome?.ok ? outcome.outcome.value : null;
				const machineWillContinue =
					approval.binding === "machine" &&
					typeof value === "object" &&
					value !== null &&
					(("checkoutContinuation" in value &&
						value.checkoutContinuation === true) ||
						("reviewContinuation" in value &&
							value.reviewContinuation === true));
				if (
					!outcome.continues &&
					((outcome.unknown && !notifyPiApproval(approval)) ||
						((!staged || (waitingTurnId && outcome.applied) || failedChange) &&
							!machineWillContinue &&
							!commandFollowupOwnsApproval(host.store, approval)))
				) {
					const conversation = decided.get(approval.conversation_id) ?? {
						first: approval,
						settled: [],
						summaries: [],
					};
					decided.set(approval.conversation_id, conversation);
					conversation.settled.push({
						index,
						approvalId,
						applied: outcome.applied,
						originTurnIds: waitingTurnId
							? [approval.turn_id, waitingTurnId]
							: [approval.turn_id],
					});
					conversation.summaries.push(outcome.summary);
					conversation.failedChange ??= failedChange;
				}
				const failed = approve && !outcome.applied;
				stopped = failed;
				// The paused turn goes on with the decision instead of a new one.
				if (outcome.continues)
					approvals.saveReceipt(approvalId, {
						applied: outcome.applied,
						turnId: approval.turn_id,
					});
				results.push({
					applied: outcome.applied,
					...(outcome.continues ? { turnId: approval.turn_id } : {}),
					...(failed
						? {
								stopped: {
									reason: outcome.unknown
										? ("unknown" as const)
										: ("failed" as const),
									...(outcome.outcome && !outcome.outcome.ok
										? { error: outcome.outcome.error }
										: {}),
								},
							}
						: {}),
				});
			}
			for (const [
				conversationId,
				{ first, settled, summaries, failedChange },
			] of decided) {
				const note: DecisionNote = {
					by: input.by,
					tediId: first.tedi_id,
					originTurnIds: [
						...new Set(
							settled.flatMap(({ originTurnIds }) =>
								originTurnIds.flatMap((id) => host.queue.createOrigins(id)),
							),
						),
					],
					text: summaries.join("\n"),
					...(!approve ? { denied: true as const } : {}),
					displayText: failedChange
						? `This did not go through: ${failedChange}. Please fix it.`
						: settled.length > 1
							? approve
								? `Approved ${settled.length} requested actions.`
								: `Denied ${settled.length} requested actions.`
							: approve
								? "Approved the requested action."
								: "Denied the requested action.",
				};
				// The person kept chatting and a turn is still working: it would race
				// a second answer. The results wait for that turn to finish.
				if (host.runningTurnIn(conversationId)) {
					host.queue.queueDecisionNote(conversationId, note);
					continue;
				}
				const { turnId } = await host.queue.sendDecisionNotes(
					scope,
					conversationId,
					[note],
				);
				for (const item of settled) {
					approvals.saveReceipt(item.approvalId, {
						applied: item.applied,
						turnId,
					});
					results[item.index] = { ...results[item.index]!, turnId };
				}
			}
			return results;
		});
	}

	/** A finished reply opted in to resuming after a specific staged change. */
	function waitForStagedApproval(turn: TurnRow, approvalId: string) {
		const approval = approvals.findInConversation(
			approvalId,
			turn.conversation_id,
		);
		if (!approval || !host.staged.get(approvalId)) return;
		const origin = host.turn(approval.turn_id);
		if (origin?.actor_id !== turn.actor_id || origin.tedi_id !== turn.tedi_id)
			return;
		if (approval.status === "pending" || approval.status === "sending") {
			approvals.saveWaitingTurn(approvalId, turn.turn_id);
		} else if (approval.status === "applied" && approval.decided_by) {
			// The person accepted while the model was still writing its reply.
			const summary = host.stagedReceipts.get(turn.turn_id)?.get(approvalId);
			if (!summary) return;
			host.queue.queueDecisionNote(turn.conversation_id, {
				by: approval.decided_by,
				tediId: turn.tedi_id,
				originTurnIds: [approval.turn_id, turn.turn_id].flatMap((id) =>
					host.queue.createOrigins(id),
				),
				text: summary,
				displayText: "Approved the requested action.",
			});
		}
	}

	/**
	 * Record one decision and, on approve, run the held call.
	 *
	 * Take the request before awaiting anything. Other decisions wait for the
	 * first caller, including while the API authorizes an account read decision.
	 */
	async function settleApproval(
		scope: WorkspaceScope,
		approval: ApprovalRow,
		input: {
			decision: "approve" | "deny";
			by: string;
			note?: string;
			alwaysAllow?: true;
			/** A file write that applies at once, not a decision made by hand. */
			automatic?: boolean;
			dependsOnRejected?: boolean;
		},
	): Promise<{
		applied: boolean;
		summary: string;
		refusal?: string;
		/** A paused script took the decision and goes on with it. */
		continues?: boolean;
		unknown?: true;
		outcome?: { ok: true; value: unknown } | { ok: false; error: string };
	} | null> {
		const approvalId = approval.approval_id;
		if (
			approval.binding === "connections" &&
			(input.automatic || host.turn(approval.turn_id)?.actor_id !== input.by)
		)
			return {
				applied: false,
				summary: "",
				refusal: "Only the person who asked for this change can decide it.",
			};
		if (
			approval.binding === "work" &&
			approval.method === "respondInteraction" &&
			(input.automatic || host.turn(approval.turn_id)?.actor_id !== input.by)
		)
			return {
				applied: false,
				summary: "",
				refusal:
					"Only the person this Work request is waiting for can decide its answer.",
			};
		if (
			(approval.binding === "person" ||
				approval.binding === "settings" ||
				approval.binding === "team") &&
			host.turn(approval.turn_id)?.actor_id !== input.by
		)
			return {
				applied: false,
				summary: "",
				refusal:
					approval.binding === "person"
						? "Only the person these priorities belong to can confirm them."
						: "Only the person who asked for this change can approve it.",
			};
		if (
			approval.binding === "workspaces" &&
			host.turn(approval.turn_id)?.actor_id !== input.by
		)
			return {
				applied: false,
				summary: "",
				refusal:
					"Only the person who asked can approve a change to their workspaces.",
			};
		if (
			approval.binding === "outputs" &&
			approval.method === "create" &&
			(JSON.parse(approval.args) as [{ asTaskResult?: boolean }?])[0]
				?.asTaskResult === true &&
			host.turn(approval.turn_id)?.actor_id !== input.by
		)
			return {
				applied: false,
				summary: "",
				refusal:
					"Only the person who asked for the task result can approve this hand-in.",
			};
		while (host.deciding.has(approvalId)) await host.deciding.get(approvalId);
		if (approvals.status(approvalId) !== "pending") return null;
		const now = new Date().toISOString();
		const state = input.decision === "approve" ? "approved" : "denied";
		let landed = () => {};
		host.deciding.set(
			approvalId,
			new Promise<void>((resolve) => {
				landed = resolve;
			}),
		);
		try {
			const rule = input.alwaysAllow
				? await commandRuleForDecision(scope, approval, input.by)
				: null;
			if (input.alwaysAllow && !rule)
				return {
					applied: false,
					summary: "",
					refusal:
						"You can only save a rule for a command on your own computer.",
				};
			if (
				approval.binding === "accounts" &&
				["read", "write"].includes(approval.method)
			) {
				const decision = await host
					.accountService()
					.decideLinkedAccountApproval({
						...scope,
						conversationId: approval.conversation_id,
						approvalRequestId: approvalId,
						by: input.by,
						decision: input.decision,
					});
				if (decision.status === "refused")
					return { applied: false, summary: "", refusal: decision.message };
			}
			const staged = host.staged.get(approvalId);
			const prepared =
				staged && input.decision === "approve"
					? await host.stagedReady(scope, approval, staged)
					: undefined;
			if (prepared && "wait" in prepared)
				return { applied: false, summary: "", refusal: prepared.wait };
			const result = await applyDecision(
				scope,
				approval,
				input,
				state,
				now,
				staged,
				prepared,
			);
			if (rule && result.outcome?.ok) {
				const command = result.outcome.value as {
					status?: string;
					error?: string;
				};
				if (
					command.status === "done" ||
					command.status === "pending" ||
					command.status === "claimed"
				)
					new CommandRules(host.store).save(input.by, approvalId, rule);
				else
					return {
						...result,
						refusal:
							command.error ??
							"The computer did not accept the command. The rule was not saved.",
					};
			}
			return result;
		} finally {
			host.deciding.delete(approvalId);
			landed();
		}
	}

	async function commandRuleForDecision(
		scope: WorkspaceScope,
		approval: ApprovalRow,
		by: string,
	) {
		if (
			approval.actor_id !== by ||
			approval.binding !== "machine" ||
			!approval.action_class ||
			approval.action_class === "always"
		)
			return null;
		const args = JSON.parse(approval.args) as unknown[];
		if (boundedEventInput(args[0]) !== args[0]) return null;
		const rule = commandRuleScope(approval.resource, approval.method, args);
		if (!rule) return null;
		const policy = await host.turnPolicy(scope, approval.turn_id);
		if (
			!policy.personSent ||
			!policy.machineAccess ||
			policy.mode === "read_only"
		)
			return null;
		const machine = workspaceMachine({
			scope,
			userId: by,
			tediId: approval.tedi_id,
			api: host.machineService(),
		});
		return (await machine.isOwn(rule.machine)) ? rule : null;
	}

	async function applyDecision(
		scope: WorkspaceScope,
		approval: ApprovalRow,
		input: {
			decision: "approve" | "deny";
			by: string;
			note?: string;
			automatic?: boolean;
			/** Rejected because the staged change it builds on was rejected. */
			dependsOnRejected?: boolean;
		},
		state: "approved" | "denied",
		now: string,
		staged?: StagedRow,
		/** For a staged change: the call accepting it runs, or why it cannot. */
		prepared?: StagedReady,
	): Promise<{
		continues?: boolean;
		unknown?: true;
		applied: boolean;
		summary: string;
		outcome?: { ok: true; value: unknown } | { ok: false; error: string };
	}> {
		const approvalId = approval.approval_id;
		const call =
			prepared && "args" in prepared
				? prepared
				: {
						args: JSON.parse(approval.args) as unknown[],
						argsHash: approval.args_hash,
					};
		if (approval.binding !== "accounts")
			host.compliance.recordApproval(approvalId, state, input.by, {
				resource: approval.resource,
				operation: approval.method,
				argsHash: call.argsHash,
			});
		approvals.recordDecision(
			approvalId,
			state === "approved" ? "sending" : "denied",
			input.by,
			now,
		);
		trackWorkspaceWaitUntil(
			host.ctx,
			host.learnDecidedTurn(scope, approval.turn_id),
		);
		host.events.append(approval.conversation_id, {
			type: "approval.decided",
			approvalId,
			decision: input.decision,
			by: input.by,
			at: now,
			...(input.automatic ? { automatic: true as const } : {}),
			...(input.dependsOnRejected ? { dependsOnRejected: true as const } : {}),
		});
		let summary: string;
		let applied = false;
		let result:
			| { ok: true; value: unknown }
			| { ok: false; error: string }
			| undefined;
		if (input.decision === "approve") {
			const settled =
				prepared && "settled" in prepared ? prepared.settled : undefined;
			const refused =
				prepared && "error" in prepared
					? { ok: false as const, error: prepared.error }
					: settled
						? { ok: true as const, value: null }
						: null;
			const schedulerChange = isChatSchedulerChange(
				approval.resource,
				approval.method,
				call.args[0],
			);
			const invoked =
				refused ??
				(await host
					.invokeBinding(
						scope,
						{
							turnId: approval.turn_id,
							conversationId: approval.conversation_id,
							actor:
								approval.binding === "memory" && approval.method === "review"
									? { id: input.by, kind: "user" }
									: { id: approval.actor_id, kind: approval.actor_kind },
						},
						approval.binding,
						approval.method,
						call.args,
						approval.binding === "accounts" ||
							schedulerChange ||
							((approval.binding === "tedi" ||
								approval.binding === "settings") &&
								!input.automatic)
							? approvalId
							: undefined,
						true,
						staged?.kind === "file_action"
							? (JSON.parse(staged.state) as WorkspaceFileState)
							: undefined,
						schedulerChange ? approval.step_id : undefined,
					)
					.catch(() => null));
			if (!invoked) return recordUnknown(approval);
			const outcome = unsavedRevision(call.args, invoked) ?? invoked;
			applied = outcome.ok;
			result = outcome;
			const status = applied ? "applied" : "failed";
			approvals.recordExecution(approvalId, status);
			const createsApp =
				approval.binding === "apps" && approval.method === "create";
			const accountRead = approval.binding === "accounts";
			const output =
				outcome.ok && !createsApp && !accountRead
					? changedOutput(outcome.value)
					: null;
			const app = outcome.ok && createsApp ? createdApp(outcome.value) : null;
			const fileUndo =
				outcome.ok && isWorkspaceFileAction(approval.binding, approval.method)
					? (outcome.value as WorkspaceFileActionResult).undo
					: undefined;
			const resultWarning =
				settled ??
				(outcome.ok &&
					(outcome.value as { taskResultWarning?: string } | null)
						?.taskResultWarning);
			const folderChange =
				outcome.ok && approval.binding === "folder"
					? folderChangeOf(outcome.value)
					: null;
			if (fileUndo) approvals.saveFileUndo(approvalId, fileUndo);
			const change =
				outcome.ok && !accountRead
					? appliedChange(
							approval,
							call.args,
							outcome.value,
							staged?.kind === "file_action"
								? (JSON.parse(staged.state) as WorkspaceFileState)
								: undefined,
						)
					: undefined;
			host.events.append(approval.conversation_id, {
				type: "approval.executed",
				approvalId,
				status,
				...(!outcome.ok
					? { error: outcome.error }
					: resultWarning
						? { error: resultWarning }
						: {}),
				...(output ? { output } : {}),
				...(app ? { app } : {}),
				...(fileUndo ? { undoFileAction: true as const } : {}),
				...(folderChange ? { folderChange } : {}),
				...(change ? { change } : {}),
			});
			const resultText = outcome.ok ? JSON.stringify(outcome.value) : "";
			const createdId =
				outcome.ok && staged?.creates
					? (outcome.value as { id?: unknown } | null)?.id
					: undefined;
			if (staged && typeof createdId === "string")
				host.staged.setResult(approvalId, createdId);
			summary = staged
				? outcome.ok
					? settled
						? `${input.by} decided the staged change ${staged.title} in the document. ${settled} Read the document to see what was kept.`
						: `Accepted by ${input.by}; the staged change ${staged.title} is now applied: ${resultText.slice(0, 2_000)}`
					: `Accepted by ${input.by}, but the staged change ${staged.title} was not applied: ${outcome.error} Nothing was changed. Fix the cause and stage it again if you can; otherwise tell the person in plain words what to do first.`
				: outcome.ok
					? accountRead
						? `The approved connected account read returned:\n${wrapUntrustedInput(resultText, "connected_account")}`
						: `Approved by ${input.by}; ${approval.binding}.${approval.method} applied: ${resultText.slice(0, 2_000)}`
					: `Approved by ${input.by} but ${approval.binding}.${approval.method} failed: ${outcome.error}`;
		} else if (staged) {
			summary = `Rejected by ${input.by}${input.note ? ` (${input.note})` : ""}: the staged change ${staged.title} was discarded and nothing was applied. Do not stage it again unless the person asks.`;
			await host
				.withdrawSuggestions(scope, approval, staged)
				.catch((error: unknown) => {
					workspaceLog.warn("Rejected suggestions stayed in the document", {
						event: "workspace.suggestions_not_withdrawn",
						error,
					});
					summary +=
						" Its suggestions could not be taken out of the document; the person can refuse them there.";
				});
			// What builds on a rejected change is rejected with it, flagged.
			const dependents = host.staged.dependents(approvalId);
			for (const dependent of dependents) {
				const row = approvals.find(dependent.approval_id);
				if (row)
					await settleApproval(scope, row, {
						decision: "deny",
						by: input.by,
						note: `it builds on ${staged.title}, which was rejected`,
						dependsOnRejected: true,
					});
			}
			if (dependents.length)
				summary += ` Also rejected because they built on it: ${dependents.map((row) => row.title).join("; ")}.`;
		} else {
			summary = `Denied by ${input.by}${input.note ? `: ${input.note}` : ""}. ${approval.binding}.${approval.method} (approval ${approvalId}) did not run. Do not retry this action unless the person asks again.`;
		}
		approvals.saveReceipt(approvalId, { applied });
		const continues = answerScript(
			approval,
			result ?? {
				ok: false,
				error: `The person denied this${input.note ? `: ${input.note}` : ""}. ${approval.binding}.${approval.method} did not run. Do not retry it or work around it unless the person asks again.`,
			},
		);
		if (!continues) notifyPiApproval(approval);
		if (staged) {
			if (!applied) approvals.clearWaitingTurn(approvalId);
			else if (!approvals.waitingTurn(approvalId)) {
				const running = host.runningTurnIn(approval.conversation_id);
				if (running) {
					const receipts =
						host.stagedReceipts.get(running.turn_id) ?? new Map();
					receipts.set(approvalId, summary);
					host.stagedReceipts.set(running.turn_id, receipts);
				}
			}
		}
		return {
			applied,
			summary,
			continues,
			...(result ? { outcome: result } : {}),
		};
	}
	return {
		status: approvals.status,
		recoverInterrupted,
		decideApproval,
		approveAllLike,
		decideApprovals,
		piApprovalProgress,
		scriptProgress,
		waitForStagedApproval,
		settleApproval,
	};
}
