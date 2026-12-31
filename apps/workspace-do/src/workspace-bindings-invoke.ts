import { assertChatUsesMemory } from "./chat-without-memory";
import type { WorkspaceFileState } from "@tedix/api-contract/schemas/workspace-file-action";
import type { BindingName } from "./binding-names";
import { CallNotApplied, unsavableTextError } from "./call-failure";
import type { WorkspaceScope } from "./env";
import {
	boundedEventInput,
	boundedEventText,
	EVENT_INPUT_CHARS,
} from "./event-ledger";
import type { StagedCapture } from "./staged-changes";
import { createStepFiles } from "./step-file";
import { stepLabel, stepSummary } from "./step-labels";
import type {
	BindingTurn,
	InvokeBinding,
	TurnPolicy,
} from "./workspace-binding-call";
import {
	appOperationEffect,
	isBackgroundBindingCall,
	isBindingName,
	prepareBindingArguments,
} from "./workspace-binding-guards";
import { handleBindingFailure } from "./workspace-binding-failure";
import type { WorkspaceBindingHost } from "./workspace-bindings-types";
import { respondingTediId } from "./workspace-chat-rows";
import {
	canReadPrivateMemoryChat,
	privateMemoryKey,
	PRIVATE_MEMORY_CHAT,
} from "./workspace-private-memory";
import { workspaceLog } from "./log";
import { assertCallNotDecided } from "./workspace-tedi-approval-answers";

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
	const stepFiles = createStepFiles(host.events, (error) =>
		workspaceLog.warn("A chat step could not name its file", {
			event: "workspace.step_file_unnamed",
			error,
			...host.diagnostics(),
		}),
	);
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
	): ReturnType<InvokeBinding> {
		if (!isBindingName(binding))
			return { ok: false, error: `Unknown binding ${binding}` };
		const prepared = prepareBindingArguments(binding, method, args);
		if (!prepared.ok) return prepared;
		args = prepared.args;
		if (
			binding === "work" &&
			["create", "offer", "startRun"].includes(method)
		) {
			const [start] = host.events.ofTurn(turn.turnId, "turn.started");
			if (start?.type === "turn.started" && start.resumedWork)
				return {
					ok: false,
					error:
						"This turn resumes an existing Work Item. Use that item instead of creating another task.",
				};
		}

		const chatPolicy = await host.turnPolicy(scope, turn.turnId);
		const backgroundTask = isBackgroundBindingCall(binding, method);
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
		)[binding] as Record<string, unknown>;
		const fn = target[method];
		if (typeof fn !== "function")
			return { ok: false, error: `${binding}.${method} is not a method` };
		const stepId = replayStepId ?? turn.callKey ?? crypto.randomUUID();
		const appEffect =
			binding === "apps" && method === "run"
				? appOperationEffect(target, args[0])
				: undefined;
		const appStepEffect = appEffect ? await appEffect : undefined;
		const started = Date.now();
		const file = await stepFiles.before(
			host.dataPort(scope, turn.actor.kind, turn, policy),
			turn.conversationId,
			binding,
			method,
			args,
		);
		const { label, kind } = stepLabel(
			binding,
			method,
			args[0],
			appStepEffect,
			file,
		);
		host.events.append(turn.conversationId, {
			type: "step.started",
			turnId: turn.turnId,
			stepId,
			// The chat's step names what is being made; a card keeps `label`.
			label,
			kind,
			tool: `${binding}.${method}`,
			...(file ? { file } : {}),
			...(args[0] === undefined ? {} : { input: boundedEventInput(args[0]) }),
		});
		try {
			// Refused here, before any check or card, so the model can correct
			// the text and nothing waits for a decision that could not apply.
			const unsavable = unsavableTextError(args);
			if (unsavable) throw new CallNotApplied(unsavable);
			assertChatUsesMemory(
				host.store,
				turn.conversationId,
				binding,
				method,
				args[0],
			);
			await assertCallNotDecided(
				host.store,
				turn.turnId,
				binding,
				method,
				args[0],
			);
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
			if (turn.callKey && host.codeRuns.get(turn.turnId)?.id !== turn.runId)
				throw new Error("The script ended before this binding returned.");
			if (
				binding === "organization" &&
				(method === "searchMemory" || method === "openMemory")
			) {
				const sender = host.turn(turn.turnId);
				if (
					sender?.actor_kind !== "user" ||
					!canReadPrivateMemoryChat(
						host.store,
						turn.conversationId,
						sender.actor_id,
					)
				)
					throw new CallNotApplied(PRIVATE_MEMORY_CHAT);
				host.store.put(privateMemoryKey(turn.conversationId), sender.actor_id);
			}
			const summary = stepSummary(binding, method, args[0], value);
			const foundFile = stepFiles.after(
				turn.conversationId,
				binding,
				method,
				args[0],
				value,
			);
			host.events.append(turn.conversationId, {
				type: "step.finished",
				turnId: turn.turnId,
				stepId,
				status: "ok",
				durationMs: Date.now() - started,
				...(summary ? { summary } : {}),
				...(foundFile ? { file: foundFile } : {}),
				...(binding === "tedi" &&
				(value as { personalRead?: unknown } | null | undefined)?.personalRead
					? { personalRead: true as const }
					: {}),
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
			return handleBindingFailure(host, scope, turn, error, {
				binding,
				method,
				args,
				stepId,
				started,
				label,
				policy,
				decided,
				backgroundTask,
				ownComputer,
				appStepEffect,
			});
		}
	};
}
