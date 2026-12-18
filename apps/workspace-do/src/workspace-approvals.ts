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
import { isWorkspaceFileAction } from "./file-actions";
import { withWorkspaceCoreStore } from "./core-store";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import type { SqlComplianceAdapter } from "./adapters";
import { isChatSchedulerChange } from "./approval-modes";
import type { StagedChanges, StagedRow } from "./staged-changes";
import type { AccountService } from "./accounts";
import { type MachineService, workspaceMachine } from "./machine";
import { CommandRules, commandRuleScope } from "./command-rules";
import { boundedEventInput, type SqlEventLedger } from "./event-ledger";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { WorkspaceStorage } from "./runtime";
import { summaryOwnsApproval } from "./workspace-command-summary";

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
function changedOutput(
	value: unknown,
): { outputId: string; revision: number } | null {
	if (!value || typeof value !== "object") return null;
	const { id, revision, kind } = value as Record<string, unknown>;
	if (typeof id !== "string" || typeof kind !== "string") return null;
	if (typeof revision !== "number" || !Number.isInteger(revision)) return null;
	return { outputId: id, revision };
}

/** The app an approved `env.apps.create` saved, read from its result. */
function createdApp(value: unknown): { appId: string; name: string } | null {
	if (!value || typeof value !== "object") return null;
	const { id, name } = value as Record<string, unknown>;
	if (typeof id !== "string" || typeof name !== "string") return null;
	return { appId: id, name: name.slice(0, 120) };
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
		"createOrigins" | "queueDecisionNote" | "sendDecisionNotes"
	>;
	readonly stagedReceipts: Map<string, Map<string, string>>;
	readonly compliance: SqlComplianceAdapter;
	readonly events: SqlEventLedger;
	expireStaged(conversationId: string): void;
	stagedReady(
		scope: WorkspaceScope,
		approval: ApprovalRow,
		staged: StagedRow,
	): Promise<
		{ args: unknown[]; argsHash: string } | { error: string } | { wait: string }
	>;
	machineService(): MachineService;
	accountService(): AccountService;
	runningTurnIn(conversationId: string): TurnRow | undefined;
	turnPolicy(scope: WorkspaceScope, turnId: string): Promise<TurnPolicy>;
	invokeBinding: InvokeBinding;
}

export function createWorkspaceApprovals(host: Host) {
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
		const [approval] = host.store.exec<ApprovalRow>(
			"SELECT * FROM approvals WHERE approval_id = ?",
			approvalId,
		);
		if (
			!approval?.action_class ||
			approval.action_class === "always" ||
			!mayDecide(approval, by)
		)
			return [];
		if (host.turn(approval.turn_id)?.status === "running") {
			const key = `approve-all:${approval.turn_id}`;
			const kinds = host.store.get<string[]>(key) ?? [];
			const kind = `${approval.resource}:${approval.action_class}`;
			if (!kinds.includes(kind)) host.store.put(key, [...kinds, kind]);
		}
		return host.store
			.exec<{ approval_id: string }>(
				"SELECT approval_id FROM approvals WHERE turn_id = ? AND resource = ? AND action_class = ? AND status = 'pending' AND approval_id != ? ORDER BY rowid ASC",
				approval.turn_id,
				approval.resource,
				approval.action_class,
				approvalId,
			)
			.map((row) => row.approval_id);
	}

	/**
	 * Decide several held writes together, one at a time in the order given;
	 * they may come from different conversations. The run stops at the first
	 * change that fails to apply, or at a request someone decided the other
	 * way, and leaves the rest waiting: a later change may build on the one
	 * that did not land. Held calls and staged changes that unblock the
	 * agent's plan can continue in one turn per conversation.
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
				const [approval] = host.store.exec<ApprovalRow>(
					"SELECT * FROM approvals WHERE approval_id = ?",
					approvalId,
				);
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
					const [current] = host.store.exec<{ status: ApprovalRow["status"] }>(
						"SELECT status FROM approvals WHERE approval_id = ?",
						approvalId,
					);
					const otherwise = approve
						? current?.status === "denied"
						: current?.status !== "denied";
					stopped = otherwise;
					results.push({
						...(host.store.get<{ applied: boolean; turnId?: string }>(
							`approval-result:${approvalId}`,
						) ?? { applied: current?.status === "applied" }),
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
				const waitKey = `approval-wait:${approvalId}`;
				const waitingTurnId = staged
					? host.store.get<string>(waitKey)
					: undefined;
				if (waitingTurnId) host.store.delete(waitKey);
				if (
					(!staged || (waitingTurnId && outcome.applied)) &&
					!summaryOwnsApproval(host.store, approval)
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
				}
				const failed = approve && !outcome.applied;
				stopped = failed;
				results.push({
					applied: outcome.applied,
					...(failed
						? {
								stopped: {
									reason: "failed" as const,
									...(outcome.outcome && !outcome.outcome.ok
										? { error: outcome.outcome.error }
										: {}),
								},
							}
						: {}),
				});
			}
			for (const [conversationId, { first, settled, summaries }] of decided) {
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
					displayText:
						settled.length > 1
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
					host.store.put(`approval-result:${item.approvalId}`, {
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
		const [approval] = host.store.exec<ApprovalRow>(
			"SELECT * FROM approvals WHERE approval_id = ? AND conversation_id = ?",
			approvalId,
			turn.conversation_id,
		);
		if (!approval || !host.staged.get(approvalId)) return;
		const origin = host.turn(approval.turn_id);
		if (origin?.actor_id !== turn.actor_id || origin.tedi_id !== turn.tedi_id)
			return;
		if (approval.status === "pending" || approval.status === "approved") {
			host.store.put(`approval-wait:${approvalId}`, turn.turn_id);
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
		outcome?: { ok: true; value: unknown } | { ok: false; error: string };
	} | null> {
		const approvalId = approval.approval_id;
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
		while (host.deciding.has(approvalId)) await host.deciding.get(approvalId);
		const [current] = host.store.exec<{ status: ApprovalRow["status"] }>(
			"SELECT status FROM approvals WHERE approval_id = ?",
			approvalId,
		);
		if (current?.status !== "pending") return null;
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
		prepared?: { args: unknown[]; argsHash: string } | { error: string },
	): Promise<{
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
		host.store.run(
			"UPDATE approvals SET status = ?, decided_by = ?, decided_at = ? WHERE approval_id = ?",
			state,
			input.by,
			now,
			approvalId,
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
			const refused =
				prepared && "error" in prepared
					? { ok: false as const, error: prepared.error }
					: null;
			const schedulerChange = isChatSchedulerChange(
				approval.resource,
				approval.method,
				call.args[0],
			);
			const outcome =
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
							(approval.binding === "tedi" && !input.automatic)
							? approvalId
							: undefined,
						true,
						staged?.kind === "file_action"
							? (JSON.parse(staged.state) as WorkspaceFileState)
							: undefined,
						schedulerChange ? approval.step_id : undefined,
					)
					.catch((error: unknown) => ({
						ok: false as const,
						error: error instanceof Error ? error.message : String(error),
					})));
			applied = outcome.ok;
			result = outcome;
			const status = applied ? "applied" : "failed";
			host.store.run(
				"UPDATE approvals SET status = ? WHERE approval_id = ?",
				status,
				approvalId,
			);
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
			if (fileUndo) host.store.put(`file-action-undo:${approvalId}`, fileUndo);
			host.events.append(approval.conversation_id, {
				type: "approval.executed",
				approvalId,
				status,
				...(!outcome.ok ? { error: outcome.error } : {}),
				...(output ? { output } : {}),
				...(app ? { app } : {}),
				...(fileUndo ? { undoFileAction: true as const } : {}),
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
					? `Accepted by ${input.by}; the staged change ${staged.title} is now applied: ${resultText.slice(0, 2_000)}`
					: `Accepted by ${input.by}, but the staged change ${staged.title} was not applied: ${outcome.error}`
				: outcome.ok
					? accountRead
						? `The approved connected account read returned:\n${wrapUntrustedInput(resultText, "connected_account")}`
						: `Approved by ${input.by}; ${approval.binding}.${approval.method} applied: ${resultText.slice(0, 2_000)}`
					: `Approved by ${input.by} but ${approval.binding}.${approval.method} failed: ${outcome.error}`;
		} else if (staged) {
			summary = `Rejected by ${input.by}${input.note ? ` (${input.note})` : ""}: the staged change ${staged.title} was discarded and nothing was applied. Do not stage it again unless the person asks.`;
			// What builds on a rejected change is rejected with it, flagged.
			const dependents = host.staged.dependents(approvalId);
			for (const dependent of dependents) {
				const [row] = host.store.exec<ApprovalRow>(
					"SELECT * FROM approvals WHERE approval_id = ?",
					dependent.approval_id,
				);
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
			summary = `Denied by ${input.by}${input.note ? `: ${input.note}` : ""}. Do not retry this action.`;
		}
		host.store.put(`approval-result:${approvalId}`, { applied });
		if (staged) {
			if (!applied) host.store.delete(`approval-wait:${approvalId}`);
			else if (!host.store.get<string>(`approval-wait:${approvalId}`)) {
				const running = host.runningTurnIn(approval.conversation_id);
				if (running) {
					const receipts =
						host.stagedReceipts.get(running.turn_id) ?? new Map();
					receipts.set(approvalId, summary);
					host.stagedReceipts.set(running.turn_id, receipts);
				}
			}
		}
		return { applied, summary, ...(result ? { outcome: result } : {}) };
	}
	return {
		decideApproval,
		approveAllLike,
		decideApprovals,
		waitForStagedApproval,
		settleApproval,
	};
}
