import { COMPUTER_ACCESS_OFF } from "@tedix/api-contract/schemas/workspace-agent-access";
import type { WorkspaceConnectionSetupAction } from "@tedix/api-contract/schemas/workspace-connection-setup";
import { workspaceAccounts } from "./accounts";
import { IMAGE_COUNT } from "./attachments";
import { workspaceMachine } from "./machine";
import { queuedPersonMessageAt } from "./workspace-message-queue-rows";
import type {
	WorkspaceBindingContext,
	WorkspaceBindingHost,
} from "./workspace-bindings-types";
import type { BindingDeps, ConnectionRequest } from "./bindings";
import { CallNotApplied } from "./call-failure";

export function workspaceMachineBinding(
	host: WorkspaceBindingHost,
	context: WorkspaceBindingContext,
	onCommandPreflight?: (ownedBySender: boolean) => void,
): BindingDeps["machine"] {
	const { scope, turn, policy, started, accountActor, codeRun } = context;
	const [opening] = host.events.ofTurn(turn.turnId, "turn.started");
	const automationOwner =
		opening?.type === "turn.started" && opening.personCreatedSchedule
			? opening.scheduledFor
			: undefined;
	const userId = policy.personSent ? accountActor?.id : automationOwner;
	return userId
		? workspaceMachine({
				scope,
				userId,
				browserOnly: !policy.machineAccess || Boolean(automationOwner),
				browserAutomation: Boolean(automationOwner),
				conversationId: turn.conversationId,
				sourceTurnId: turn.turnId,
				browserMessageAt: () => {
					if (automationOwner) return;
					const queued = queuedPersonMessageAt(host.store, turn.turnId, userId);
					if (queued !== undefined) return queued;
					if (
						started?.actor_kind === "user" &&
						opening?.type === "turn.started" &&
						!opening.fromAppId &&
						!opening.runReport &&
						!opening.commandReport &&
						!opening.checkoutContinuation &&
						!opening.resumeReadOfTurnId &&
						!opening.resumedWork &&
						!opening.retryOfTurnId &&
						!opening.continueOfTurnId &&
						!opening.scheduledFor
					)
						return Date.parse(started.started_at);
				},
				tediId: started?.tedi_id,
				api: host.machineService(),
				signal: host.running.get(turn.turnId)?.signal,
				onCommandPreflight,
				subscribeCommand: (callId, label, followup) =>
					host.subscribeCommand(turn, callId, label, followup),
				subscribeContinuation: (callId, kind) =>
					host.subscribeContinuation(turn, callId, kind),
				combineBackgroundResults: (input) =>
					host.combineBackgroundResults(turn, input),
				waitUntil: (promise) => host.ctx.waitUntil(promise),
				viewPicture:
					codeRun && codeRun.id === turn.runId
						? ({ callId, data }) => {
								if (!codeRun.supportsImages)
									return "This model cannot view pictures. Read the page with snapshot instead.";
								const images = codeRun.imageAttachments;
								if (images.some((image) => image.resourceId === callId)) return;
								if (images.length >= IMAGE_COUNT)
									return `At most ${IMAGE_COUNT} pictures fit in one step. Look at this one in the next step with env.machine.read({ callId }).`;
								images.push({
									resourceId: callId,
									mimeType: "image/jpeg",
									size: data.length,
									data,
								});
							}
						: undefined,
				blockInvestigation: (block) =>
					host.blockInvestigation(
						scope,
						turn,
						{ userId, tediId: started?.tedi_id ?? null },
						block,
						// Offered only where its computer reads run without asking.
						!policy.shared && policy.mode !== "ask_every_time",
					),
				followFile: codeRun
					? (machine, read) => {
							codeRun.files.push(() =>
								host.followFile(
									turn.turnId,
									turn.conversationId,
									machine,
									read,
								),
							);
						}
					: undefined,
			})
		: undefined;
}

export function workspaceResourceBindingDeps(
	host: WorkspaceBindingHost,
	context: WorkspaceBindingContext,
	machine: BindingDeps["machine"],
): Pick<
	BindingDeps,
	| "accountActor"
	| "connectedAccountActor"
	| "availableConnections"
	| "requestLink"
	| "drive"
	| "accounts"
	| "connectionSetup"
	| "machine"
	| "machineUnavailable"
	| "computerReadsAsk"
	| "readOnlyCommands"
	| "readOnly"
	| "requestConnection"
> {
	const {
		scope,
		turn,
		policy,
		data,
		started,
		accountActor,
		approvalRequestId,
	} = context;
	const tediId = turn.actor.kind === "tedi" ? turn.actor.id : started?.tedi_id;
	// No signed-in person sent this turn: a schedule or a tedi started it.
	const unattended = started !== undefined && started.actor_kind !== "user";
	const [opening] = unattended
		? host.events.ofTurn(turn.turnId, "turn.started")
		: [];
	const scheduledFor =
		opening?.type === "turn.started" ? opening.scheduledFor : undefined;
	const accountCaller = tediId
		? {
				binding: {
					id: tediId,
					kind: "tedi" as const,
					organizationId: scope.organizationId,
				},
				actor: { kind: "tedi" as const, tediId },
			}
		: accountActor
			? {
					binding: accountActor,
					actor: { kind: "user" as const, id: accountActor.id },
				}
			: scheduledFor
				? {
						binding: turn.actor,
						actor: { kind: "schedule" as const, personId: scheduledFor },
					}
				: undefined;
	const connectedAccountActor = accountCaller?.binding;
	// One id per source and turn, so a repeated ask shows one card.
	const requestConnection = (request: ConnectionRequest) =>
		void host.events.append(turn.conversationId, {
			type: "connection.requested",
			turnId: turn.turnId,
			requestId: `${turn.turnId}:${request.resourceId}`,
			...request,
		});
	return {
		accountActor,
		connectedAccountActor,
		availableConnections:
			accountActor && policy.personSent
				? () => host.turnConnections(scope, turn.turnId, accountActor.id)
				: undefined,
		requestLink:
			accountActor && policy.personSent
				? ({ connections, reason }) => {
						// Shared chat history carries opaque choices only. Labels and account metadata
						// are resolved again for the viewer, never replayed to another person.
						host.events.append(turn.conversationId, {
							type: "connections.proposed",
							turnId: turn.turnId,
							requestId: `${turn.turnId}:connections`,
							connections: connections.map((connection) => connection.id),
							reason,
						});
					}
				: undefined,
		drive:
			accountActor && policy.personSent
				? (request) =>
						host.accountService().readLinkedDrive({
							...scope,
							userId: accountActor.id,
							request,
						})
				: undefined,
		accounts:
			accountCaller &&
			workspaceAccounts({
				scope,
				conversationId: turn.conversationId,
				actor: accountCaller.actor,
				unattended,
				data,
				api: host.accountService(),
				requestConnection: ({ resumeRead, ...request }) =>
					requestConnection({
						...request,
						...(resumeRead && policy.personSent && !policy.shared
							? { resumeRead }
							: {}),
					}),
				approvalRequestId,
				// Unattended, the standing permission is the only way through.
				allowStanding: unattended
					? policy.mode !== "read_only"
					: policy.mode === "auto",
				sender: tediId && policy.personSent ? accountActor?.id : undefined,
			}),
		...(accountActor && policy.personSent && !policy.shared
			? {
					connectionSetup: async (call: WorkspaceConnectionSetupAction) => {
						const reply = await host.connectionSetup({
							...scope,
							userId: accountActor.id,
							turnId: turn.turnId,
							call,
						});
						if (reply.status === "refused")
							throw new CallNotApplied(reply.message);
						return reply.result;
					},
				}
			: {}),
		machine,
		...(machine && (!policy.personSent || !policy.machineAccess)
			? { machineUnavailable: COMPUTER_ACCESS_OFF }
			: {}),
		computerReadsAsk: policy.shared,
		...(policy.readOnlyCommands
			? { readOnlyCommands: policy.readOnlyCommands }
			: {}),
		readOnly: policy.mode === "read_only",
		requestConnection,
	};
}
