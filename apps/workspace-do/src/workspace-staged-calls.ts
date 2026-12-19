import {
	type BindingTurn,
	type InvokeBinding,
	type TurnPolicy,
	type WorkspaceCodeRun,
	ENDED_CODE_RUN_ERROR,
} from "./workspace-binding-call";
import type { createWorkspaceMessageQueue } from "./workspace-message-queue";
import {
	type TurnRow,
	approvalParties,
	type ApprovalRow,
} from "./workspace-chat-rows";
import type {
	WorkspaceFileActionResult,
	WorkspaceFileRequest,
} from "@tedix/api-contract/schemas/workspace-file-action";
import {
	isWorkspaceFileAction,
	parseWorkspaceFileAction,
} from "./file-actions";
import { withWorkspaceCoreStore } from "./core-store";
import { hashArguments } from "@tedix/agent-governance/hash";
import { STAGED_REASON } from "./approval-modes";
import {
	contentDiff,
	STAGED_NOTE,
	STAGED_TTL_MS,
	STAGED_WORK_PREFIX,
	type StagedCapture,
	type StagedChanges,
	type StagedOutputState,
	type StagedRow,
	type StagedWorkState,
	stagedTitle,
	stagedWorkSummary,
} from "./staged-changes";
import type { TenantDataPort } from "./data-port-tenant";
import type { BindingName } from "./binding-names";
import { boundedEventInput, type SqlEventLedger } from "./event-ledger";
import type { ActorKind, WorkspaceEnv, WorkspaceScope } from "./env";
import type { WorkspaceStorage } from "./runtime";

interface Host {
	readonly env: WorkspaceEnv;
	readonly ctx: DurableObjectState;
	bindScope(scope: WorkspaceScope): void;
	turn(turnId: string): TurnRow | undefined;
	readonly codeRuns: ReadonlyMap<string, Pick<WorkspaceCodeRun, "id">>;
	readonly store: WorkspaceStorage;
	readonly staged: StagedChanges;
	readonly events: SqlEventLedger;
	readonly queue: Pick<
		ReturnType<typeof createWorkspaceMessageQueue>,
		"createOrigins"
	>;
	readonly deciding: ReadonlyMap<string, Promise<void>>;
	invokeBinding: InvokeBinding;
	workspaceFileAction(
		input: WorkspaceFileRequest,
	): Promise<WorkspaceFileActionResult>;
	bindings(
		scope: WorkspaceScope,
		turn: BindingTurn,
		policy: TurnPolicy,
		approvalRequestId: undefined,
		staging: StagedCapture,
	): Record<BindingName, object>;
	tenantDataPort(scope: WorkspaceScope, actorKind: ActorKind): TenantDataPort;
}

export function createWorkspaceStagedCalls(host: Host) {
	/**
	 * Called by the sandbox loopback: run one method of one wrapped binding
	 * for a turn that is running, on behalf of the code run that turn is
	 * waiting for. Code that timed out, failed or finished may still be
	 * executing; its calls are refused here, so it changes nothing after the
	 * model was told how it ended. A held write is stored as a pending approval
	 * and comes back as "Approval required: …"; the model goes on with other
	 * work. The agent's own create or edit of a workspace file is not held:
	 * it is applied here and the call returns its result.
	 */
	async function callBinding(
		scope: WorkspaceScope,
		input: {
			turnId: string;
			runId: string;
			binding: string;
			method: string;
			args: unknown[];
		},
	): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(scope);
			const turn = host.turn(input.turnId);
			if (!turn || turn.status !== "running")
				return { ok: false, error: "This turn is no longer running" };
			if (host.codeRuns.get(input.turnId)?.id !== input.runId)
				return { ok: false, error: ENDED_CODE_RUN_ERROR };
			return host.invokeBinding(
				scope,
				{
					turnId: input.turnId,
					runId: input.runId,
					conversationId: turn.conversation_id,
					actor: {
						id: turn.tedi_id ?? turn.actor_id,
						kind: turn.tedi_id ? "tedi" : turn.actor_kind,
					},
					tediId: turn.tedi_id,
				},
				input.binding,
				input.method,
				input.args,
			);
		});
	}

	/**
	 * Stage one held call for its conversation. A file write runs its binding
	 * against the pending layer, so an edit changes the staged state exactly
	 * as it would change the file; edits of one file fold into one staged
	 * change pinned to the revision the first one read. A Work call is kept
	 * as asked. The agent gets the staged state and a note that it is not
	 * applied.
	 */
	async function stageCall(
		scope: WorkspaceScope,
		turn: BindingTurn,
		policy: TurnPolicy,
		call: { binding: string; method: string; args: unknown[]; stepId: string },
		approvalId: string,
	): Promise<{ ok: true; value: unknown }> {
		const now = new Date();
		const expiresAt = new Date(now.getTime() + STAGED_TTL_MS).toISOString();
		if (call.binding === "work")
			return stageWork(scope, turn, call, approvalId, now, expiresAt);
		if (isWorkspaceFileAction(call.binding, call.method)) {
			if (turn.actor.kind !== "user")
				throw new Error("A person must send the turn");
			const action = parseWorkspaceFileAction(
				call.binding,
				call.method,
				call.args[0],
			);
			const argsHash = await hashArguments(call.args);
			const repeated = host.store.exec<{ state: string; approval_id: string }>(
				"SELECT s.state AS state, s.approval_id AS approval_id FROM staged_changes s JOIN approvals a ON a.approval_id = s.approval_id WHERE s.conversation_id = ? AND a.status = 'pending' AND a.binding = ? AND a.method = ? AND a.args_hash = ? LIMIT 1",
				turn.conversationId,
				call.binding,
				call.method,
				argsHash,
			)[0];
			if (repeated)
				return {
					ok: true,
					value: {
						item: JSON.parse(repeated.state),
						staged: STAGED_NOTE,
						approvalId: repeated.approval_id,
					},
				};
			const { item } = await host.workspaceFileAction({
				...scope,
				phase: "prepare",
				action,
				userId: turn.actor.id,
			});
			const verb = call.method[0]!.toUpperCase() + call.method.slice(1);
			const destination =
				"title" in action
					? action.title
					: "name" in action
						? action.name
						: "workspaceId" in action
							? action.workspaceId
							: undefined;
			const title = `${verb} “${item.name}”${destination ? ` to “${destination}”` : ""}`;
			insertStaged(turn, call.stepId, approvalId, {
				binding: call.binding,
				method: call.method,
				args: call.args,
				resource: action.kind,
				argsHash,
			});
			host.staged.insert({
				approval_id: approvalId,
				conversation_id: turn.conversationId,
				kind: "file_action",
				target_id: item.id,
				creates: 0,
				title,
				base_revision: null,
				edits: 1,
				state: JSON.stringify(item),
				depends_on: null,
				staged_at: now.toISOString(),
				expires_at: expiresAt,
			});
			host.events.append(turn.conversationId, {
				type: "approval.requested",
				...approvalParties(host.turn(turn.turnId)),
				turnId: turn.turnId,
				stepId: call.stepId,
				approvalId,
				title,
				reason: STAGED_REASON,
				input: boundedEventInput(call.args[0]),
				target: { id: item.id, title: item.name },
				staged: { kind: "file_action", expiresAt },
			});
			return { ok: true, value: { item, staged: STAGED_NOTE, approvalId } };
		}

		const capture: StagedCapture = { writes: [] };
		const staging = host.bindings(scope, turn, policy, undefined, capture)[
			call.binding as BindingName
		] as Record<string, (...args: unknown[]) => Promise<unknown>>;
		const value = await staging[call.method]!(...call.args);
		const [write, ...more] = capture.writes;
		if (!write || more.length)
			throw new Error("This change could not be staged; nothing was changed");
		const existing = host.staged.pendingFor(
			turn.conversationId,
			write.outputId,
			"output",
		);
		const creates = write.op === "create";
		if (creates) {
			// An approval continuation answers the original request, not a new
			// request for another copy. Keep the existing proposal and its content.
			const origins = host.queue.createOrigins(turn.turnId);
			const repeated = host.store
				.exec<{ approval_id: string; turn_id: string }>(
					"SELECT s.approval_id AS approval_id, a.turn_id AS turn_id FROM staged_changes s JOIN approvals a ON a.approval_id = s.approval_id WHERE s.conversation_id = ? AND s.kind = 'output' AND s.creates = 1 AND json_extract(s.state, '$.output.title') = ? AND json_extract(s.state, '$.output.kind') = ? ORDER BY s.rowid DESC",
					turn.conversationId,
					write.output.title,
					write.output.kind,
				)
				.find((row) =>
					host.queue
						.createOrigins(row.turn_id)
						.some((id) => origins.includes(id)),
				);
			if (repeated) {
				await host.deciding.get(repeated.approval_id);
				const prior = host.staged.get(repeated.approval_id)!;
				if (prior.status === "pending")
					return {
						ok: true,
						value: {
							...(JSON.parse(prior.state) as StagedOutputState).output,
							staged: STAGED_NOTE,
							approvalId: prior.approval_id,
						},
					};
				if (prior.status === "applied" && prior.result_id)
					return {
						ok: true,
						value: await host
							.tenantDataPort(scope, turn.actor.kind)
							.getOutput(prior.result_id),
					};
				throw new Error(
					"This file creation was already decided and is not pending. Do not propose it again unless the person asks.",
				);
			}
		}
		const applyArgs = creates
			? [{ title: write.output.title, content: write.output.content }]
			: [
					{
						outputId: write.outputId,
						content: write.output.content,
						expectedRevision: write.baseRevision,
					},
				];
		const argsHash = await hashArguments(applyArgs);
		const state: StagedOutputState = { output: write.output };
		const title = stagedTitle({
			kind: "output",
			creates,
			output: write.output,
			edits: (existing?.edits ?? 0) + 1,
		});
		const real = creates
			? null
			: await host
					.tenantDataPort(scope, turn.actor.kind)
					.getOutput(write.outputId)
					.catch(() => null);
		const card = {
			kind: "output" as const,
			expiresAt,
			diff: contentDiff(real?.content, write.output.content),
		};
		const input = boundedEventInput({
			title: write.output.title,
			kind: write.output.kind,
			...(creates ? {} : { outputId: write.outputId }),
		});
		if (existing) {
			host.store.run(
				"UPDATE approvals SET args = ?, args_hash = ? WHERE approval_id = ?",
				JSON.stringify(applyArgs),
				argsHash,
				existing.approval_id,
			);
			host.staged.fold(existing.approval_id, {
				title,
				state: JSON.stringify(state),
				expiresAt,
			});
			host.events.append(turn.conversationId, {
				type: "approval.restaged",
				approvalId: existing.approval_id,
				title,
				input,
				staged: card,
			});
		} else {
			insertStaged(turn, call.stepId, approvalId, {
				binding: "outputs",
				method: creates ? "create" : "revise",
				args: applyArgs,
				resource: "output",
				argsHash,
			});
			host.staged.insert({
				approval_id: approvalId,
				conversation_id: turn.conversationId,
				kind: "output",
				target_id: write.outputId,
				creates: creates ? 1 : 0,
				title,
				base_revision: creates ? null : write.baseRevision,
				edits: 1,
				state: JSON.stringify(state),
				depends_on: null,
				staged_at: now.toISOString(),
				expires_at: expiresAt,
			});
			host.events.append(turn.conversationId, {
				type: "approval.requested",
				...approvalParties(host.turn(turn.turnId)),
				turnId: turn.turnId,
				stepId: call.stepId,
				approvalId,
				title,
				reason: STAGED_REASON,
				input,
				...(real ? { target: { id: real.id, title: real.title } } : {}),
				staged: card,
			});
		}
		return {
			ok: true,
			value: {
				...(value as StagedOutputState["output"]),
				approvalId: existing?.approval_id ?? approvalId,
			},
		};
	}

	async function stageWork(
		scope: WorkspaceScope,
		turn: BindingTurn,
		call: { method: string; args: unknown[]; stepId: string },
		approvalId: string,
		now: Date,
		expiresAt: string,
	): Promise<{ ok: true; value: unknown }> {
		const method = call.method as StagedWorkState["method"];
		const input = { ...(call.args[0] as Record<string, unknown>) };
		let targetId: string;
		let targetTitle: string;
		let dependsOn: string | null = null;
		if (method === "create") {
			if (typeof input.title !== "string" || !input.title.trim())
				throw new Error("A Work Item needs a title");
			targetId = `${STAGED_WORK_PREFIX}${crypto.randomUUID()}`;
			targetTitle = input.title;
		} else {
			const named = String(input.workItemId ?? "");
			const created = named.startsWith(STAGED_WORK_PREFIX)
				? host.staged.creating(turn.conversationId, named)
				: undefined;
			if (named.startsWith(STAGED_WORK_PREFIX) && !created)
				throw new Error("Work Item not found");
			if (created?.result_id) input.workItemId = created.result_id;
			else if (created && created.status !== "pending")
				throw new Error(
					"This Work Item was staged in this chat and is not filed: it was rejected or expired.",
				);
			else if (created) dependsOn = created.approval_id;
			targetId = String(input.workItemId);
			targetTitle =
				created && !created.result_id
					? created.title
					: ((
							await host
								.tenantDataPort(scope, turn.actor.kind)
								.getWork(targetId)
								.catch(() => null)
						)?.title ?? targetId);
		}
		const args = [input];
		const title = stagedTitle({
			kind: "work",
			method,
			title: targetTitle,
			input,
		});
		insertStaged(turn, call.stepId, approvalId, {
			binding: "work",
			method,
			args,
			resource: "work",
			argsHash: await hashArguments(args),
		});
		const state: StagedWorkState = { method, input };
		host.staged.insert({
			approval_id: approvalId,
			conversation_id: turn.conversationId,
			kind: "work",
			target_id: targetId,
			creates: method === "create" ? 1 : 0,
			title: method === "create" ? targetTitle : title,
			base_revision: null,
			edits: 1,
			state: JSON.stringify(state),
			depends_on: dependsOn,
			staged_at: now.toISOString(),
			expires_at: expiresAt,
		});
		host.events.append(turn.conversationId, {
			type: "approval.requested",
			...approvalParties(host.turn(turn.turnId)),
			turnId: turn.turnId,
			stepId: call.stepId,
			approvalId,
			title,
			reason: STAGED_REASON,
			input: boundedEventInput(input),
			staged: {
				kind: "work",
				expiresAt,
				...(dependsOn ? { dependsOn } : {}),
			},
		});
		const row = host.staged.get(approvalId)!;
		return {
			ok: true,
			value:
				method === "create"
					? { ...stagedWorkSummary(row), staged: STAGED_NOTE, approvalId }
					: {
							workItemId: targetId,
							change: title,
							staged: STAGED_NOTE,
							approvalId,
						},
		};
	}

	function insertStaged(
		turn: BindingTurn,
		stepId: string,
		approvalId: string,
		call: {
			binding: string;
			method: string;
			args: unknown[];
			resource: string;
			argsHash: string;
		},
	) {
		host.store.run(
			"INSERT INTO approvals (approval_id, turn_id, conversation_id, step_id, binding, method, args, resource, args_hash, actor_id, actor_kind, tedi_id, status, action_class) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'change')",
			approvalId,
			turn.turnId,
			turn.conversationId,
			stepId,
			call.binding,
			call.method,
			JSON.stringify(call.args),
			call.resource,
			call.argsHash,
			turn.actor.id,
			turn.actor.kind,
			turn.tediId ?? null,
		);
	}

	/**
	 * What accepting a staged change runs, or why it cannot run. A file must
	 * still be at the revision the change was staged on: one that moved is
	 * stale and is not force-applied. A change that builds on another waits
	 * for that one; a Work call on a staged Work Item names the filed item.
	 */
	async function stagedReady(
		scope: WorkspaceScope,
		approval: ApprovalRow,
		staged: StagedRow,
	): Promise<
		{ args: unknown[]; argsHash: string } | { error: string } | { wait: string }
	> {
		const args = JSON.parse(approval.args) as unknown[];
		if (staged.kind === "output" && !staged.creates) {
			const real = await host
				.tenantDataPort(scope, approval.actor_kind)
				.getOutput(staged.target_id)
				.catch(() => null);
			if (!real)
				return {
					error: `Not applied: “${staged.title}” can no longer be found.`,
				};
			if (real.revision !== staged.base_revision)
				return {
					error: `Stale, not applied: the file changed since this was staged (staged on revision ${staged.base_revision}, now revision ${real.revision}). Ask the agent to stage it again on the current file.`,
				};
		}
		if (staged.depends_on) {
			const base = host.staged.get(staged.depends_on);
			if (base?.status === "pending")
				return {
					wait: `Accept “${base.title}” first: this change builds on it.`,
				};
			if (!base?.result_id)
				return {
					error:
						"Not applied: it builds on a staged change that was rejected or did not apply.",
				};
			const resolved = [
				{ ...(args[0] as Record<string, unknown>), workItemId: base.result_id },
			];
			return { args: resolved, argsHash: await hashArguments(resolved) };
		}
		return { args, argsHash: approval.args_hash };
	}

	/**
	 * Staged changes nobody decided in time expire with a notice on the
	 * card; nothing is applied. What builds on an expired change expires
	 * with it.
	 */
	function expireStaged(conversationId: string) {
		const now = new Date().toISOString();
		const expire = (row: StagedRow) => {
			if (host.staged.get(row.approval_id)?.status !== "pending") return;
			host.store.delete(`approval-wait:${row.approval_id}`);
			host.store.run(
				"UPDATE approvals SET status = 'expired', decided_by = 'expired', decided_at = ? WHERE approval_id = ? AND status = 'pending'",
				now,
				row.approval_id,
			);
			host.events.append(conversationId, {
				type: "approval.decided",
				approvalId: row.approval_id,
				decision: "deny",
				by: "expired",
				at: now,
				expired: true,
			});
			for (const dependent of host.staged.dependents(row.approval_id))
				expire(dependent);
		};
		for (const row of host.staged.expired(conversationId, now)) expire(row);
	}
	return { callBinding, stageCall, stagedReady, expireStaged };
}
