import { personTimeZoneKey } from "./chat-schedules";
import { APP_DRAFT_WAITS_FOR_CARD } from "@tedix/api-contract/schemas/workspace-app-draft";
import { hashArguments } from "@tedix/agent-governance/hash";
import { CallRefusedError } from "@tedix/agent-governance/wrap-binding";
import {
	OsAppDraftConflictError,
	OsAppEditMatchError,
} from "@tedix/db/queries/os-workspaces/collaboration-app-edit";
import { AccountReadHeld } from "./accounts";
import { READ_ONLY_REASON } from "./adapters";
import { approvalTargetOf } from "./bindings/chat-actions";
import { folderPreviewOf, folderTarget } from "./bindings/folder";
import {
	actionClass,
	READ_ONLY_REFUSAL,
	STAGED_REASON,
} from "./approval-modes";
import {
	fileWriteAppliesAtOnce,
	ownOutputEditAppliesAtOnce,
} from "./auto-approval";
import { CallNotApplied, callFailureText } from "./call-failure";
import { chatActionGate } from "./chat-actions";
import type { WorkspaceScope } from "./env";
import { isWorkspaceFileAction } from "./file-actions";
import { workspaceLog } from "./log";
import { stepFailure, turnFailureReason } from "./turn-failure";
import { commandFollowupOwnsApproval } from "./workspace-command-summary";
import { organizedChatTarget } from "./workspace-chat-management";
import { workspaceCardTarget } from "./workspace-management";
import {
	appCardReadTitles,
	draftWaits,
	showStagedAppDraftCard,
} from "./workspace-app-cards";
import {
	bindingApprovalCard,
	type BindingApprovalCardContext,
} from "./workspace-binding-approval-card";
import type { BindingTurn } from "./workspace-binding-call";
import { isReadCall } from "./workspace-binding-guards";
import type { WorkspaceBindingHost } from "./workspace-bindings-types";
import { approvalParties, type ApprovalRow } from "./workspace-chat-rows";

export async function handleBindingFailure(
	host: WorkspaceBindingHost,
	scope: WorkspaceScope,
	turn: BindingTurn,
	error: unknown,
	call: BindingApprovalCardContext & {
		started: number;
		label: string;
		decided: boolean;
	},
) {
	const { binding, method, args, stepId, started, label, policy, decided } =
		call;
	const notAccepted = error instanceof CallNotApplied;
	// The error's text can hold what people wrote, so it stays in the chat.
	if (!(error instanceof CallRefusedError || error instanceof AccountReadHeld))
		workspaceLog.info("Workspace chat step failed", {
			event: "workspace.step_failed",
			turnId: turn.turnId,
			step: `${binding}.${method}`,
			reason: notAccepted ? "not_accepted" : turnFailureReason(error),
		});
	let message =
		error instanceof CallRefusedError &&
		error.decision.reason === READ_ONLY_REASON
			? READ_ONLY_REFUSAL
			: callFailureText(error);
	// A binding can throw after the service committed the write. Preserve
	// uncertainty for the approval instead of returning a definite failure.
	if (
		(decided || turn.callKey) &&
		!(error instanceof CallRefusedError) &&
		!(error instanceof AccountReadHeld) &&
		!(error instanceof CallNotApplied) &&
		!(error instanceof OsAppDraftConflictError) &&
		!(error instanceof OsAppEditMatchError) &&
		!isReadCall(binding, method)
	) {
		if (turn.callKey) throw error; // The journal records the unknown step atomically.
		host.events.append(turn.conversationId, {
			type: "step.finished",
			turnId: turn.turnId,
			stepId,
			status: "error",
			durationMs: Date.now() - started,
			...stepFailure("The action’s result is unknown."),
		});
		throw error;
	}
	if (binding === "apps" && method === "publishDraft") {
		const request = args[0] as
			| { appId?: unknown; proposalId?: unknown; rationale?: unknown }
			| undefined;
		const draft = await host.knownAppDraft(scope, turn, request);
		if (draft) {
			const summary =
				typeof request?.rationale === "string"
					? request.rationale.trim().slice(0, 2_000)
					: "";
			// The app's Code tab publishes the same draft with the same sentence.
			if (summary) await host.describeAppDraft(scope, turn, draft, summary);
			showStagedAppDraftCard(host, turn, {
				...draft,
				...(summary ? { summary } : {}),
			});
			// Waiting for a person on the card is an answer, not a failure.
			if (message.includes(APP_DRAFT_WAITS_FOR_CARD))
				return draftWaits(host, turn, stepId, started, message);
		}
	}
	// A script a person started pauses at the call. Other turns have nobody
	// waiting in the chat, and a background command reports by itself.
	const pauses =
		!decided &&
		policy.personSent &&
		turn.callKey !== undefined &&
		!commandFollowupOwnsApproval(host.store, {
			turn_id: turn.turnId,
			binding,
			args: JSON.stringify(args),
		});
	let waitsFor: string | undefined;
	if (error instanceof AccountReadHeld) {
		const requestArgs = args.slice(0, 3);
		const [inserted] = host.store.exec<{ approval_id: string }>(
			"INSERT OR IGNORE INTO approvals (approval_id, turn_id, conversation_id, step_id, binding, method, args, resource, args_hash, actor_id, actor_kind, tedi_id, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending') RETURNING approval_id",
			error.approvalId,
			turn.turnId,
			turn.conversationId,
			stepId,
			binding,
			method,
			JSON.stringify(requestArgs),
			"connected_account",
			await hashArguments(requestArgs),
			turn.actor.id,
			turn.actor.kind,
			turn.tediId ?? null,
		);
		if (inserted) {
			waitsFor = error.approvalId;
			host.events.append(turn.conversationId, {
				type: "approval.requested",
				...approvalParties(host.turn(turn.turnId)),
				turnId: turn.turnId,
				stepId,
				approvalId: error.approvalId,
				title: label,
				reason:
					"Someone with build access to this workspace must decide this. A personal account is decided only by its own person.",
				// A person must be able to review the exact outgoing write.
				input: {
					resourceId: args[0],
					toolName: args[1],
					...(method === "write" ? { args: args[2] } : {}),
				},
			});
		}
	}
	const finishStep = (outcome: { ok: boolean; error?: string }) =>
		host.events.append(turn.conversationId, {
			type: "step.finished",
			turnId: turn.turnId,
			stepId,
			status: outcome.ok ? "ok" : "error",
			durationMs: Date.now() - started,
			...(outcome.error ? stepFailure(outcome.error) : {}),
		});
	if (
		error instanceof CallRefusedError &&
		error.decision.verdict === "needs_approval"
	) {
		// Staged instead of waiting: the agent keeps working on the
		// staged state and the person decides on the review card.
		if (error.decision.reason === STAGED_REASON && !decided) {
			const staged = await host.stagedCalls
				.stageCall(
					scope,
					turn,
					policy,
					{ binding, method, args, stepId, resource: error.record.resource },
					error.record.id,
				)
				.catch((failure: unknown) => ({
					ok: false as const,
					error: callFailureText(failure),
				}));
			host.events.append(turn.conversationId, {
				type: "step.finished",
				turnId: turn.turnId,
				stepId,
				status: staged.ok ? "ok" : "error",
				durationMs: Date.now() - started,
				...(staged.ok
					? {
							summary:
								typeof staged.value === "object" &&
								staged.value !== null &&
								"staged" in staged.value
									? "Staged for review, not applied"
									: "Already created; using the saved file",
						}
					: stepFailure(staged.error)),
			});
			return staged;
		}
		// The staged draft already owns the decision card and its sequence.
		if (binding === "apps" && method === "publishDraft")
			return draftWaits(
				host,
				turn,
				stepId,
				started,
				`This chat's approval mode asks before publishing app changes. ${APP_DRAFT_WAITS_FOR_CARD}`,
			);
		// The same change asked for again gets no second card.
		const [waiting] = host.store.exec<{ approval_id: string }>(
			"SELECT approval_id FROM approvals WHERE conversation_id = ? AND binding = ? AND method = ? AND args_hash = ? AND status = 'pending' LIMIT 1",
			turn.conversationId,
			binding,
			method,
			error.record.argsHash,
		);
		if (waiting) {
			const repeated = `${message}. This exact change is already waiting for the person's decision; do not propose it again.`;
			finishStep({ ok: false, error: repeated });
			return { ok: false as const, error: repeated };
		}
		const approvalId = error.record.id;
		const cls = actionClass({
			resource: error.record.resource,
			operation: method,
			riskTier:
				error.decision.riskTier === "unclassified"
					? undefined
					: error.decision.riskTier,
			destructive:
				error.decision.reason === "destructive_unapproved" ||
				chatActionGate(binding, method) === "ask",
			args,
			organizationId: scope.organizationId,
		});
		const autoChange = policy.personSent && policy.mode === "auto";
		const risk = {
			destructive:
				error.decision.riskTier !== "bounded_write" ||
				error.decision.blastRadius !== "single_resource",
		};
		const change = folderPreviewOf(error);
		const appliesNow =
			(!isWorkspaceFileAction(binding, method) ||
				(autoChange && cls === "change")) &&
			((change && autoChange) ||
				fileWriteAppliesAtOnce(binding, method, args, risk) ||
				// Auto mode: removing blocks from a file this tedi created in
				// this conversation; version history is the way back.
				(autoChange &&
					typeof turn.tediId === "string" &&
					ownOutputEditAppliesAtOnce(
						binding,
						method,
						args,
						(id) =>
							host.store.get(`created-output:${turn.conversationId}:${id}`) ===
							turn.tediId,
						risk,
					)));
		host.store.run(
			"INSERT OR IGNORE INTO approvals (approval_id, turn_id, conversation_id, step_id, binding, method, args, resource, args_hash, actor_id, actor_kind, tedi_id, status, action_class) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
			approvalId,
			turn.turnId,
			turn.conversationId,
			stepId,
			binding,
			method,
			JSON.stringify(args),
			error.record.resource,
			error.record.argsHash,
			turn.actor.id,
			turn.actor.kind,
			turn.tediId ?? null,
			cls,
		);
		const request = args[0];
		const outputId =
			request && typeof request === "object" && "outputId" in request
				? request.outputId
				: null;
		const target =
			approvalTargetOf(error) ??
			folderTarget(binding, request) ??
			(typeof outputId === "string"
				? await host
						.dataPort(scope, turn.actor.kind)
						.getOutput(outputId)
						.catch(() => null)
				: binding === "chat" && method === "organize"
					? await organizedChatTarget(host, scope, turn.turnId, request)
					: await workspaceCardTarget(host, scope, turn, binding, args));
		const mayRead =
			binding === "apps" &&
			request &&
			typeof request === "object" &&
			"reads" in request
				? await appCardReadTitles(host, scope, turn, request)
				: [];
		const approvalEvent = bindingApprovalCard(
			turn.turnId,
			host.turn(turn.turnId),
			error,
			call,
			{
				cls,
				appliesNow,
				target,
				mayRead,
				change,
				// The person who wrote, also when a tedi answers them.
				timeZone:
					host.store.get<string>(
						personTimeZoneKey(host.turn(turn.turnId)?.actor_id ?? ""),
					) ?? null,
			},
		);
		host.events.append(turn.conversationId, approvalEvent);
		const [held] = appliesNow
			? host.store.exec<ApprovalRow>(
					"SELECT * FROM approvals WHERE approval_id = ?",
					approvalId,
				)
			: [];
		if (held) {
			// Recorded under whoever the turn acts for, applied now, and
			// the turn gets the result.
			const settled = await host.approvals.settleApproval(scope, held, {
				decision: "approve",
				by: turn.actor.id,
				automatic: true,
			});
			const outcome = settled?.outcome ?? {
				ok: false as const,
				error: "The change could not be applied",
			};
			finishStep(outcome.ok ? { ok: true } : outcome);
			return outcome;
		}
		waitsFor = approvalId;
		message = `${message}. It waits for the person's decision on its card and is not applied yet; carry on with work that does not depend on it.`;
	}
	host.events.append(turn.conversationId, {
		type: "step.finished",
		turnId: turn.turnId,
		stepId,
		status: "error",
		durationMs: Date.now() - started,
		...stepFailure(message, notAccepted),
	});
	return {
		ok: false as const,
		error: message,
		...(pauses && waitsFor ? { held: waitsFor } : {}),
	};
}
