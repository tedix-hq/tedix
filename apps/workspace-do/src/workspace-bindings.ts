import { memberAgentDefaults } from "./member-agent-defaults";
import type { BindingTurn, TurnPolicy } from "./workspace-binding-call";
import type { WorkspaceFileState } from "@tedix/api-contract/schemas/workspace-file-action";
import {
	agreedPriorities,
	previousReply,
	prioritiesInput,
} from "./person-priorities";
import { trackWorkspaceWaitUntil } from "./core-store";
import type { Actor, Source } from "@tedix/agent-governance/types";
import { actionClass, MACHINE_WRITE_RESOURCE } from "./approval-modes";
import {
	type StagedCapture,
	stagingAccountability,
	stagingCompliance,
} from "./staged-changes";
import { buildWorkspaceBindings } from "./bindings";
import { CommandRules, commandRuleScope } from "./command-rules";
import type { MachineCallInput } from "./machine-rpc";
import { localFolderConfig } from "@tedix/api-contract/schemas/local-folder";
import { folderPort, showFolderPicture } from "./bindings/folder";
import { createWebPort } from "./web";
import type { WorkspaceScope } from "./env";
import type {
	WorkspaceBindingContext,
	WorkspaceBindingHost,
} from "./workspace-bindings-types";
import { workspaceOutputBindingDeps } from "./workspace-bindings-outputs";
import { workspaceChatActionDeps } from "./workspace-bindings-chat-actions";
import { workspaceAppBindingDeps } from "./workspace-bindings-apps";
import { workspaceChatBindingDeps } from "./workspace-bindings-chat";
import {
	workspaceMachineBinding,
	workspaceResourceBindingDeps,
} from "./workspace-bindings-resources";
import { createWorkspaceBindingInvoker } from "./workspace-bindings-invoke";
import { taskPageWorkId } from "./workspace-turn-input";
import { workspaceLog } from "./log";

export function createWorkspaceBindings(host: WorkspaceBindingHost) {
	const generatingImages = new Set<string>();

	/**
	 * The person answered a reply that showed this text. Anything else,
	 * including a turn that started by itself, waits on a card.
	 */
	function prioritiesConfirmed(turn: BindingTurn, args: unknown): boolean {
		const [started] = host.events.ofTurn(turn.turnId, "turn.started");
		if (
			started?.type !== "turn.started" ||
			started.fromAppId ||
			started.handedFrom ||
			started.runReport ||
			started.commandReport ||
			started.checkoutContinuation ||
			started.backgroundTask ||
			// Set on the turn that reports decided cards.
			host.store.get(`create-origins:${turn.turnId}`)
		)
			return false;
		const input = prioritiesInput(Array.isArray(args) ? args[0] : args);
		return (
			!("error" in input) &&
			agreedPriorities(
				previousReply(host.store, turn.conversationId, turn.turnId),
				started.text,
				input.text,
			)
		);
	}

	function bindings(
		scope: WorkspaceScope,
		turn: BindingTurn,
		policy: TurnPolicy,
		approvalRequestId?: string,
		/** Run against the conversation's pending layer: file writes stage. */
		staging?: StagedCapture,
		fileActionExpected?: WorkspaceFileState,
		onCommandPreflight?: (ownedBySender: boolean) => void,
	) {
		const source: Source = {
			surface: "workspace_object",
			traceId: turn.turnId,
		};
		const actor: Actor = {
			id: turn.actor.id,
			kind: turn.actor.kind === "external_agent" ? "agent" : turn.actor.kind,
			organizationId: scope.organizationId,
		};
		const data = host.dataPort(scope, turn.actor.kind, turn, policy, staging);
		const started = host.turn(turn.turnId);
		const accountActor: Actor | undefined =
			started?.actor_kind === "user"
				? {
						id: started.actor_id,
						kind: "user",
						organizationId: scope.organizationId,
					}
				: undefined;
		const codeRun = approvalRequestId
			? undefined
			: host.codeRuns.get(turn.turnId);
		const context: WorkspaceBindingContext = {
			scope,
			turn,
			policy,
			data,
			started,
			accountActor,
			codeRun,
			approvalRequestId,
		};
		const machine = workspaceMachineBinding(host, context, onCommandPreflight);
		const [opening] = host.events.ofTurn(turn.turnId, "turn.started");
		const taskId =
			policy.personSent &&
			accountActor &&
			((turn.actor.kind === "user" && accountActor.id === turn.actor.id) ||
				(turn.actor.kind === "tedi" && started?.tedi_id === turn.actor.id)) &&
			opening?.type === "turn.started"
				? taskPageWorkId(opening.focus)
				: undefined;
		const folder = localFolderConfig(host.env);
		return buildWorkspaceBindings({
			folder: folder
				? folderPort(
						folder,
						scope.workspaceId,
						turn.conversationId,
						(path, data) => showFolderPicture(codeRun, path, data),
					)
				: undefined,
			memory: host.memory,
			memoryMode: async () => {
				// Match readBrief without returning lessons or personal preferences.
				if (
					!policy.personSent ||
					!accountActor ||
					!(await host.onlyOpenableBy(scope, accountActor.id))
				)
					return "manual";
				const defaults = await memberAgentDefaults(
					host.env,
					scope,
					accountActor.id,
				).catch(() => undefined);
				return host.memory.memoryMode(defaults?.privateLearning);
			},
			data,
			createTaskResult: taskId
				? async (input, expectedVersion) => {
						const task = await data.prepareChatTaskResult(
							taskId,
							expectedVersion,
						);
						const output = await data.createOutput(input);
						if (staging) {
							staging.taskResultVersion = task.version;
							return output;
						}
						try {
							await task.handIn(output.id);
							return { ...output, taskResult: { workItemId: taskId } };
						} catch (error) {
							workspaceLog.warn("Saved document could not be handed in", {
								event: "workspace.task_result_hand_in_failed",
								traceId: turn.turnId,
								error,
							});
							return {
								...output,
								taskResultWarning:
									"The document was saved in Files, but the task result could not be recorded.",
							};
						}
					}
				: undefined,
			...workspaceOutputBindingDeps(
				host,
				context,
				generatingImages,
				fileActionExpected,
			),
			runs: data,
			...workspaceResourceBindingDeps(host, context, machine),
			...workspaceChatBindingDeps(host, context),
			...workspaceChatActionDeps(host, context),
			compliance: staging
				? stagingCompliance
				: host.compliance.under({
						turnId: turn.turnId,
						mode: policy.mode,
						computerReadsHeld: policy.shared,
						personSent: policy.personSent,
						approvalRequestId,
						allowedWithoutCard: async (call) => {
							if (
								call.resource === "person" &&
								call.operation === "savePriorities"
							)
								return prioritiesConfirmed(turn, call.args)
									? "confirmed_in_chat"
									: false;
							if (!machine || !accountActor) return false;
							const args = Array.isArray(call.args) ? call.args : [call.args];
							// What always asks, such as a destructive command, still does.
							if (
								actionClass({
									...call,
									args,
									organizationId: scope.organizationId,
								}) === "always"
							)
								return false;
							if (
								call.resource === MACHINE_WRITE_RESOURCE &&
								(await machine.terminalGranted(args[0] as MachineCallInput))
							)
								return "machine_owner_grant";
							const rule = commandRuleScope(
								call.resource,
								call.operation,
								args,
							);
							if (!rule) return false;
							const rules = new CommandRules(host.store);
							return (
								rules.has(accountActor.id, rule) &&
								(await machine.isOwn(rule.machine)) &&
								rules.has(accountActor.id, rule) &&
								"saved_command_approval"
							);
						},
						approvedAll: (resource, cls) =>
							(
								host.store.get<string[]>(`approve-all:${turn.turnId}`) ?? []
							).includes(`${resource}:${cls}`),
					}),
			accountability: staging
				? stagingAccountability
				: {
						append: async (input) => {
							host.store.put("activity-scope", scope);
							const record = await host.ledger.append(input);
							await host.scheduleAlarm(Date.now() + host.keepaliveMs);
							// The record is saved here and the alarm retries its
							// publication, so no call waits for the shared feed.
							trackWorkspaceWaitUntil(host.ctx, host.activity.flushActivity());
							return record;
						},
						list: (query) => host.ledger.list(query),
						get: (id) => host.ledger.get(id),
						export: () => host.ledger.export(),
					},
			actor,
			source,
			web: createWebPort(host.store, turn.conversationId, host.webFetch()),
			...workspaceAppBindingDeps(host, context),
		});
	}

	return {
		bindings,
		invokeBinding: createWorkspaceBindingInvoker(host, bindings),
	};
}
