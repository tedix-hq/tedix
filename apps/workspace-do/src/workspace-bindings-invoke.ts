import { AccountReadHeld } from "./accounts";
import { APPROVAL_MODE_TEXT } from "@tedix/api-contract/utils/approval-holds";
import {
	approvalParties,
	respondingTediId,
	type ApprovalRow,
} from "./workspace-chat-rows";
import type { BindingTurn, TurnPolicy } from "./workspace-binding-call";
import type { WorkspaceScope } from "./env";
import type { WorkspaceBindingHost } from "./workspace-bindings-types";
import type { WorkspaceFileState } from "@tedix/api-contract/schemas/workspace-file-action";
import { WorkspaceWorkAnswerSchema } from "@tedix/api-contract/schemas/workspace-work-inbox";
import { APP_DRAFT_WAITS_FOR_CARD } from "@tedix/api-contract/schemas/workspace-app-draft";
import { CallRefusedError } from "@tedix/agent-governance/wrap-binding";
import { hashArguments } from "@tedix/agent-governance/hash";
import { READ_ONLY_REASON } from "./adapters";
import {
	actionClass,
	READ_ONLY_REFUSAL,
	STAGED_REASON,
} from "./approval-modes";
import { commandRuleScope } from "./command-rules";
import { isWorkspaceFileAction } from "./file-actions";
import { callFailureText, unsavableTextError } from "./call-failure";
import { webApprovalTitle } from "./web";
import {
	appCardReadTitles,
	draftWaits,
	newAppCardInput,
	showStagedAppDraftCard,
} from "./workspace-app-cards";
import { workspaceLog } from "./log";
import type { StagedCapture } from "./staged-changes";
import { BINDING_NAMES, type BindingName } from "./binding-names";
import {
	boundedEventInput,
	boundedEventText,
	EVENT_INPUT_CHARS,
} from "./event-ledger";
import {
	fileWriteAppliesAtOnce,
	ownOutputEditAppliesAtOnce,
} from "./auto-approval";
import { stepLabel, stepSummary } from "./step-labels";
import { stepFailure } from "./turn-failure";

export function createWorkspaceBindingInvoker(
	host: WorkspaceBindingHost,
	bindings: (
		scope: WorkspaceScope,
		turn: BindingTurn,
		policy: TurnPolicy,
		approvalRequestId?: string,
		staging?: StagedCapture,
		fileActionExpected?: WorkspaceFileState,
		onCommandPreflight?: (ownedBySender: boolean) => void,
	) => Record<BindingName, object>,
) {
	return async function invokeBinding(
		scope: WorkspaceScope,
		turn: BindingTurn,
		binding: string,
		method: string,
		args: unknown[],
		approvalRequestId?: string,
		/** The person decided this call: it runs or fails, it never stages. */
		decided = false,
		fileActionExpected?: WorkspaceFileState,
		replayStepId?: string,
	): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
		if (!(BINDING_NAMES as readonly string[]).includes(binding))
			return { ok: false, error: `Unknown binding ${binding}` };
		if (binding === "work" && method === "respondInteraction") {
			const answer = WorkspaceWorkAnswerSchema.safeParse(args[0]);
			if (!answer.success || boundedEventInput(answer.data) !== answer.data)
				return {
					ok: false,
					error:
						"Give the request ID, its current version and an answer short enough to show on the review card.",
				};
			args = [answer.data];
		}
		const chatPolicy = await host.turnPolicy(scope, turn.turnId);
		const backgroundTask =
			(binding === "chat" && method === "scheduleTask") ||
			(binding === "work" && method === "startRun");
		const policy =
			backgroundTask && chatPolicy.backgroundMode
				? { ...chatPolicy, mode: chatPolicy.backgroundMode }
				: chatPolicy;
		if (!decided) host.stagedCalls.expireStaged(turn.conversationId);
		let ownComputer = false;
		const target = bindings(
			scope,
			turn,
			policy,
			approvalRequestId,
			undefined,
			fileActionExpected,
			(ownedBySender) => {
				ownComputer = ownedBySender;
			},
		)[binding as BindingName] as Record<string, unknown>;
		const fn = target[method];
		if (typeof fn !== "function")
			return { ok: false, error: `${binding}.${method} is not a method` };
		const stepId = replayStepId ?? crypto.randomUUID();
		// Running an app step that only reads counts as a read, not a change.
		let appStepEffect: "read" | "write" | undefined;
		if (binding === "apps" && method === "run") {
			const { appId, name } = (args[0] ?? {}) as {
				appId?: string;
				name?: string;
			};
			const operations = target.operations;
			if (typeof operations === "function")
				appStepEffect = await (
					operations as (input: unknown) => Promise<{
						operations: Array<{ name: string; effect: "read" | "write" }>;
					}>
				)({ appId })
					.then((app) => app.operations.find((op) => op.name === name)?.effect)
					.catch(() => undefined);
		}
		const { label, kind } = stepLabel(binding, method, args[0], appStepEffect);
		const started = Date.now();
		host.events.append(turn.conversationId, {
			type: "step.started",
			turnId: turn.turnId,
			stepId,
			// The chat's step names what is being made; a card keeps `label`.
			label,
			kind,
			tool: `${binding}.${method}`,
			...(args[0] === undefined ? {} : { input: boundedEventInput(args[0]) }),
		});
		try {
			// Refused here, before any check or card, so the model can correct
			// the text and nothing waits for a decision that could not apply.
			const unsavable = unsavableTextError(args);
			if (unsavable) throw new Error(unsavable);
			const value = await (fn as (...a: unknown[]) => Promise<unknown>)(
				...args,
			);
			const json = value === undefined ? "null" : JSON.stringify(value);
			if (binding === "outputs" && method === "create") {
				const createdId = (value as { id?: unknown } | null | undefined)?.id;
				// An approved create is replayed for the original turn.
				const origin = host.turn(turn.turnId);
				const creatorTediId = origin && respondingTediId(origin);
				if (typeof createdId === "string" && creatorTediId)
					host.store.put(
						`created-output:${turn.conversationId}:${createdId}`,
						creatorTediId,
					);
			}
			const startedRun = binding === "work" && method === "startRun";
			if (
				binding === "work" &&
				(startedRun || method === "create") &&
				host.turn(turn.turnId)?.actor_kind === "user"
			) {
				const result = value as { id?: string; workItemId?: string };
				const workItemId = startedRun ? result.workItemId : result.id;
				if (workItemId)
					await host
						.linkConversationWork(scope, turn, workItemId)
						.catch((error: unknown) =>
							workspaceLog.warn(
								"Work Item was created but the conversation link failed",
								{
									event: "workspace.work_link_failed",
									error,
									...host.diagnostics(),
								},
							),
						);
			}
			const summary = stepSummary(binding, method, args[0], value);
			host.events.append(turn.conversationId, {
				type: "step.finished",
				turnId: turn.turnId,
				stepId,
				status: "ok",
				durationMs: Date.now() - started,
				...(summary ? { summary } : {}),
				...(value === undefined
					? {}
					: {
							result: startedRun
								? json
								: boundedEventText(json, EVENT_INPUT_CHARS),
						}),
				...(startedRun ? { tool: "work.startRun" } : {}),
			});
			return { ok: true, value: JSON.parse(json) };
		} catch (error: unknown) {
			let message =
				error instanceof CallRefusedError &&
				error.decision.reason === READ_ONLY_REASON
					? READ_ONLY_REFUSAL
					: callFailureText(error);
			if (binding === "apps" && method === "publishDraft") {
				const draft = await host.knownAppDraft(
					scope,
					turn,
					args[0] as { appId?: unknown; proposalId?: unknown } | undefined,
				);
				if (draft) {
					showStagedAppDraftCard(host, turn, draft);
					// Waiting for a person on the card is an answer, not a failure.
					if (message.includes(APP_DRAFT_WAITS_FOR_CARD))
						return draftWaits(host, turn, stepId, started, message);
				}
			}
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
				if (inserted)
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
			if (
				error instanceof CallRefusedError &&
				error.decision.verdict === "needs_approval"
			) {
				const finishStep = (outcome: { ok: boolean; error?: string }) =>
					host.events.append(turn.conversationId, {
						type: "step.finished",
						turnId: turn.turnId,
						stepId,
						status: outcome.ok ? "ok" : "error",
						durationMs: Date.now() - started,
						...(outcome.error ? stepFailure(outcome.error) : {}),
					});
				// Staged instead of waiting: the agent keeps working on the
				// staged state and the person decides on the review card.
				if (error.decision.reason === STAGED_REASON && !decided) {
					const staged = await host.stagedCalls
						.stageCall(
							scope,
							turn,
							policy,
							{ binding, method, args, stepId },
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
					return { ok: false, error: repeated };
				}
				const approvalId = error.record.id;
				const cls = actionClass({
					resource: error.record.resource,
					operation: method,
					riskTier:
						error.decision.riskTier === "unclassified"
							? undefined
							: error.decision.riskTier,
					destructive: error.decision.reason === "destructive_unapproved",
					args,
					organizationId: scope.organizationId,
				});
				const appliesNow =
					(!isWorkspaceFileAction(binding, method) ||
						(policy.personSent &&
							policy.mode === "auto" &&
							cls === "change")) &&
					(fileWriteAppliesAtOnce(binding, method, args, {
						destructive:
							error.decision.riskTier !== "bounded_write" ||
							error.decision.blastRadius !== "single_resource",
					}) ||
						// Auto mode: removing blocks from a file this tedi created in
						// this conversation; version history is the way back.
						(policy.personSent &&
							policy.mode === "auto" &&
							typeof turn.tediId === "string" &&
							ownOutputEditAppliesAtOnce(
								binding,
								method,
								args,
								(id) =>
									host.store.get(
										`created-output:${turn.conversationId}:${id}`,
									) === turn.tediId,
								{
									destructive:
										error.decision.riskTier !== "bounded_write" ||
										error.decision.blastRadius !== "single_resource",
								},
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
					typeof outputId === "string"
						? await host
								.dataPort(scope, turn.actor.kind)
								.getOutput(outputId)
								.catch(() => null)
						: null;
				const mayRead =
					binding === "apps" &&
					request &&
					typeof request === "object" &&
					"reads" in request
						? await appCardReadTitles(host, scope, turn, request)
						: [];
				const approvalEvent = {
					type: "approval.requested" as const,
					...approvalParties(host.turn(turn.turnId)),
					turnId: turn.turnId,
					stepId,
					approvalId,
					// Web and tedi cards name the site or tool when the call supplies it.
					title:
						(binding === "web" && method === "fetch"
							? webApprovalTitle(args[0])
							: null) ??
						(binding === "tedi" && method === "call"
							? stepLabel(binding, method, args[0]).label
							: stepLabel(binding, method, undefined, appStepEffect).label),
					reason: error.decision.reason,
					reviewExplanation:
						cls === "always"
							? "This action needs a person's decision in every approval mode."
							: `${APPROVAL_MODE_TEXT[policy.mode].label}: this ${backgroundTask ? "background task" : "action"} requires review.`,
					policy: error.decision.gate,
					input: boundedEventInput(
						binding === "apps" && method === "create"
							? newAppCardInput(args[0], mayRead)
							: binding === "apps" && method === "allowRead"
								? { ...(request as object), mayRead }
								: args[0],
					),
					...(target ? { target: { id: target.id, title: target.title } } : {}),
					...(appliesNow ? { automatic: true as const } : {}),
					...(ownComputer &&
					policy.mode !== "read_only" &&
					cls !== "always" &&
					boundedEventInput(request) === request &&
					commandRuleScope(error.record.resource, method, args)
						? { canAlwaysAllowCommand: true as const }
						: {}),
					// What Tedix always asks for is decided one at a time.
					...(!appliesNow && cls !== "always"
						? { approveAllInTurn: true as const }
						: {}),
				};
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
				message = `${message}. It waits for the person's decision on its card and is not applied yet; carry on with work that does not depend on it.`;
			}
			host.events.append(turn.conversationId, {
				type: "step.finished",
				turnId: turn.turnId,
				stepId,
				status: "error",
				durationMs: Date.now() - started,
				...stepFailure(message),
			});
			return { ok: false, error: message };
		}
	};
}
