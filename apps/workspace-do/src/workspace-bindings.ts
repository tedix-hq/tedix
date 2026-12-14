import type { createWorkspaceStagedCalls } from "./workspace-staged-calls";
import type { createWorkspaceApprovals } from "./workspace-approvals";
import {
	type BindingTurn,
	type HandOff,
	type TurnPolicy,
	type WorkspaceCodeRun,
	ENDED_CODE_RUN_ERROR,
} from "./workspace-binding-call";
import type { createWorkspaceActivity } from "./workspace-activity";
import {
	type TurnRow,
	respondingTediId,
	approvalParties,
	type ApprovalRow,
} from "./workspace-chat-rows";
import { TrackWorkDraftSchema } from "@tedix/api-contract/schemas/workspace-work-chat";
import type {
	WorkspaceFileActionResult,
	WorkspaceFileRequest,
	WorkspaceFileState,
} from "@tedix/api-contract/schemas/workspace-file-action";
import { isWorkspaceFileAction } from "./file-actions";
import {
	APP_DRAFT_WAITS_FOR_CARD,
	type AppDraftWaiting,
	type StagedAppDraft,
} from "@tedix/api-contract/schemas/workspace-app-draft";
import { trackWorkspaceWaitUntil } from "./core-store";
import type { Actor, Source } from "@tedix/agent-governance/types";
import { CallRefusedError } from "@tedix/agent-governance/wrap-binding";
import { hashArguments } from "@tedix/agent-governance/hash";
import {
	READ_ONLY_REASON,
	type SqlAccountabilityAdapter,
	type SqlComplianceAdapter,
} from "./adapters";
import { COMPUTER_ACCESS_OFF } from "@tedix/api-contract/schemas/workspace-agent-access";
import {
	actionClass,
	READ_ONLY_REFUSAL,
	STAGED_REASON,
	TEDI_TOOL_RESOURCE,
} from "./approval-modes";
import {
	type StagedCapture,
	stagingAccountability,
	stagingCompliance,
} from "./staged-changes";
import { buildWorkspaceBindings, type ConnectionRequest } from "./bindings";
import type { AvailableWorkspaceConnection } from "@tedix/api-contract/schemas/workspace-available-connections";
import {
	AccountReadHeld,
	workspaceAccounts,
	type AccountService,
} from "./accounts";
import { type MachineService, workspaceMachine } from "./machine";
import { CommandRules, commandRuleScope } from "./command-rules";
import { type PersonService, workspacePerson } from "./person";
import {
	WorkspaceWorkAnswerSchema,
	type WorkspaceWorkInboxInput,
} from "@tedix/api-contract/schemas/workspace-work-inbox";
import { type ChatDestinationService, workspaceChat } from "./chat";
import { chatSchedules } from "./chat-schedules";
import { type TediGuestService, workspaceTedi } from "./tedi";
import type {
	GuestBrowserViewer,
	GuestTurnScope,
} from "@tedix/api-contract/schemas/tedi-guest-turn";
import type { SqlMemoryAdapter } from "./memory-adapter";
import { callFailureText, unsavableTextError } from "./call-failure";
import { MAX_VIEWS_PER_TURN } from "./views";
import { MAX_TOOL_IMAGES_PER_TURN } from "./tool-images";
import { createWebPort, type FetchFn, webApprovalTitle } from "./web";
import {
	IMAGE_BYTES,
	IMAGE_COUNT,
	isPublishedChatUpload,
	workspaceImageAttachment,
	workspaceChatUpload,
} from "./attachments";
import type { TenantDataPort } from "./data-port-tenant";
import { BINDING_NAMES, type BindingName } from "./declarations";
import {
	boundedEventInput,
	boundedEventText,
	EVENT_INPUT_CHARS,
	type SqlEventLedger,
} from "./event-ledger";
import type { ActorKind, WorkspaceEnv, WorkspaceScope } from "./env";
import { workspaceLog, type WorkspaceLogFields } from "./log";
import {
	fileWriteAppliesAtOnce,
	ownOutputEditAppliesAtOnce,
} from "./auto-approval";
import type { WorkspaceStorage } from "./runtime";
import { stepFailure, stepLabel, stepSummary } from "./wire";

/**
 * What the card for a new app shows: its name, what it is for, the size
 * of each file and the titles of the workspace files it may read. The source
 * itself stays with the held call, so the card never loses the name to a
 * large file.
 */
function newAppCardInput(request: unknown, mayRead: string[]): unknown {
	if (!request || typeof request !== "object") return request;
	const { name, description, files } = request as Record<string, unknown>;
	return {
		...(typeof name === "string" ? { name: name.slice(0, 120) } : {}),
		...(typeof description === "string"
			? { description: description.slice(0, 2_000) }
			: {}),
		...(mayRead.length ? { mayRead } : {}),
		files:
			files && typeof files === "object" && !Array.isArray(files)
				? Object.fromEntries(
						Object.entries(files)
							.slice(0, 50)
							.map(([path, text]) => [
								path.slice(0, 80),
								`${typeof text === "string" ? text.length : 0} characters`,
							]),
					)
				: {},
	};
}

interface Host {
	turn(turnId: string): TurnRow | undefined;
	readonly codeRuns: ReadonlyMap<string, WorkspaceCodeRun>;
	readonly events: SqlEventLedger;
	readonly running: ReadonlyMap<string, AbortController>;
	readonly ctx: DurableObjectState;
	readonly memory: SqlMemoryAdapter;
	readonly env: WorkspaceEnv;
	readonly store: WorkspaceStorage;
	scheduleAlarm(due: number): Promise<void>;
	readonly compliance: SqlComplianceAdapter;
	readonly ledger: SqlAccountabilityAdapter;
	readonly activity: Pick<
		ReturnType<typeof createWorkspaceActivity>,
		"flushActivity"
	>;
	readonly viewsShown: Map<string, number>;
	readonly toolImagesShown: Map<string, number>;
	readonly stagedCalls: Pick<
		ReturnType<typeof createWorkspaceStagedCalls>,
		"expireStaged" | "stageCall"
	>;
	diagnostics(): Partial<WorkspaceLogFields>;
	readonly approvals: Pick<
		ReturnType<typeof createWorkspaceApprovals>,
		"settleApproval"
	>;
	readonly keepaliveMs: number;
	dataPort(
		scope: WorkspaceScope,
		actorKind: ActorKind,
		turn?: { conversationId: string; turnId: string },
		policy?: TurnPolicy,
		staging?: StagedCapture,
	): TenantDataPort;
	machineService(): MachineService;
	followFile(
		turnId: string,
		conversationId: string,
		machine: string,
		read: (active: () => boolean) => Promise<string>,
	): Promise<string>;
	workspaceFileAction(
		input: WorkspaceFileRequest,
	): Promise<WorkspaceFileActionResult>;
	linkConversationWork(
		scope: WorkspaceScope,
		turn: { conversationId: string; turnId: string },
		workItemId: string,
	): Promise<{ workItemId: string }>;
	turnConnections(
		scope: WorkspaceScope,
		turnId: string,
		userId: string,
	): Promise<AvailableWorkspaceConnection[]>;
	accountService(): AccountService;
	onlyOpenableBy(scope: WorkspaceScope, userId: string): Promise<boolean>;
	personService(): PersonService;
	guestTurn(
		scope: WorkspaceScope,
		turnId: string,
	): Promise<{ scope: GuestTurnScope; service: TediGuestService } | null>;
	browserViewer(
		scope: WorkspaceScope,
		senderId: string,
		turnId: string,
		conversationId: string,
		approvalRequestId?: string,
	): GuestBrowserViewer;
	mayHandOff(turnId: string): boolean;
	handOffTarget(
		scope: WorkspaceScope,
		senderId: string,
		fromTediId: string | null,
		tedi: string,
	): Promise<Omit<HandOff, "note">>;
	chatDestinationService(): ChatDestinationService;
	conversationRow(conversationId: string): void;
	webFetch(): FetchFn | undefined;
	viewAppSlug(organizationId: string): Promise<string>;
	turnPolicy(scope: WorkspaceScope, turnId: string): Promise<TurnPolicy>;
	knownAppDraft(
		scope: WorkspaceScope,
		turn: { conversationId: string; turnId: string },
		input: { appId?: unknown; proposalId?: unknown } | undefined,
	): Promise<StagedAppDraft | undefined>;
}

export function createWorkspaceBindings(host: Host) {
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
		// One id per source and turn, so a repeated ask shows one card.
		const requestConnection = (request: ConnectionRequest) =>
			void host.events.append(turn.conversationId, {
				type: "connection.requested",
				turnId: turn.turnId,
				requestId: `${turn.turnId}:${request.resourceId}`,
				...request,
			});
		const machine =
			accountActor && policy.personSent && policy.machineAccess
				? workspaceMachine({
						scope,
						userId: accountActor.id,
						conversationId: turn.conversationId,
						tediId: started?.tedi_id,
						api: host.machineService(),
						signal: host.running.get(turn.turnId)?.signal,
						onCommandPreflight,
						waitUntil: (promise) => host.ctx.waitUntil(promise),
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
		return buildWorkspaceBindings({
			memory: host.memory,
			data,
			fileAction:
				accountActor && policy.personSent
					? (action) =>
							host.workspaceFileAction({
								...scope,
								phase: "apply",
								userId: accountActor.id,
								turnId: turn.turnId,
								action,
								expected: fileActionExpected,
							})
					: undefined,
			chatFile: (resourceId) =>
				host.events.hasChatFile(turn.conversationId, resourceId)
					? workspaceChatUpload(host.env.SKILL_ARTIFACTS, scope, resourceId)
					: Promise.resolve(null),
			viewOutputImage:
				codeRun && codeRun.id === turn.runId
					? async (outputId, file) => {
							if (!codeRun.supportsImages)
								throw new Error("This model cannot view images");
							const image = await workspaceImageAttachment(
								host.env.SKILL_ARTIFACTS,
								scope,
								file,
								() => isPublishedChatUpload(data, outputId, file.resourceId),
							);
							if (!image)
								throw new Error(
									"This Output is not a readable PNG, JPEG or WebP image",
								);
							if (host.codeRuns.get(turn.turnId) !== codeRun)
								throw new Error(ENDED_CODE_RUN_ERROR);
							const images = codeRun.imageAttachments;
							if (
								images.some(
									(ref) =>
										ref.outputId === outputId &&
										ref.resourceId === image.resourceId,
								)
							)
								return;
							if (
								images.length >= IMAGE_COUNT ||
								images.reduce((total, ref) => total + ref.size, image.size) >
									IMAGE_BYTES
							)
								throw new Error(
									"This Output image exceeds the image budget for this request",
								);
							images.push({ ...image, outputId });
						}
					: undefined,
			screenshotLink: async (attachmentId) => {
				const seq = host.events.chatFileSequence(
					turn.conversationId,
					attachmentId,
				);
				const output =
					seq === undefined ? await data.getOutput(attachmentId) : null;
				const file =
					seq !== undefined
						? { workspaceId: scope.workspaceId, resourceId: attachmentId }
						: output?.status === "active" && output.content?.kind === "document"
							? output.content.file
							: undefined;
				const image =
					file &&
					(await workspaceImageAttachment(
						host.env.SKILL_ARTIFACTS,
						scope,
						file,
						async () => seq !== undefined || output?.id === file.resourceId,
					));
				if (!image) throw new Error("The screenshot attachment is unavailable");
				if (seq === undefined)
					return `[Screenshot](/outputs/${encodeURIComponent(attachmentId)})`;
				const query = new URLSearchParams({
					pane: "chat",
					conversation: turn.conversationId,
					chatFile: `${attachmentId}:${seq}`,
				});
				return `[Screenshot](/workspace/${encodeURIComponent(scope.workspaceId)}?${query})`;
			},
			linkWork:
				accountActor && policy.personSent
					? (workItemId) => host.linkConversationWork(scope, turn, workItemId)
					: undefined,
			offerWork:
				accountActor && policy.personSent
					? (input) => {
							const draft = TrackWorkDraftSchema.parse(input);
							const offerId = crypto.randomUUID();
							host.store.put(`work-offer:${turn.conversationId}:${offerId}`, {
								draft,
								turnId: turn.turnId,
							});
							host.events.append(turn.conversationId, {
								type: "work.offer",
								turnId: turn.turnId,
								draft,
								offerId,
							});
							return { offerId };
						}
					: undefined,
			runs: data,
			accountActor,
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
				accountActor &&
				workspaceAccounts({
					scope,
					conversationId: turn.conversationId,
					userId: accountActor.id,
					data,
					api: host.accountService(),
					requestConnection,
					approvalRequestId,
				}),
			machine,
			...(policy.personSent && !policy.machineAccess
				? { machineUnavailable: COMPUTER_ACCESS_OFF }
				: {}),
			computerReadsAsk: policy.shared,
			...(policy.readOnlyCommands
				? { readOnlyCommands: policy.readOnlyCommands }
				: {}),
			readOnly: policy.mode === "read_only",
			browserApprovalId: approvalRequestId,
			...(accountActor && policy.personSent && !policy.shared
				? {
						workInboxSender: { ...scope, senderSubject: accountActor.id },
						workInbox: (request: WorkspaceWorkInboxInput) => {
							const api = host.env.API_SERVICE as unknown as {
								workspaceWorkInbox(
									input: WorkspaceWorkInboxInput,
								): Promise<unknown>;
							};
							return api.workspaceWorkInbox(request);
						},
					}
				: {}),
			person:
				accountActor &&
				workspacePerson({
					scope,
					userId: accountActor.id,
					onlyOpenableBySender: () =>
						host.onlyOpenableBy(scope, accountActor.id),
					api: host.personService(),
				}),
			tedi:
				accountActor && started?.tedi_id
					? workspaceTedi({
							guest: () => host.guestTurn(scope, turn.turnId),
							browserViewer: () =>
								host.browserViewer(
									scope,
									accountActor.id,
									turn.turnId,
									turn.conversationId,
									approvalRequestId,
								),
							// One card per request, also when the agent asks again.
							requestApproval: (request) => {
								const shown = host.events
									.ofTurn(turn.turnId, "tedi_approval.requested")
									.some(
										(event) =>
											event.type === "tedi_approval.requested" &&
											event.approvalId === request.approvalId,
									);
								if (!shown)
									host.events.append(turn.conversationId, {
										type: "tedi_approval.requested",
										turnId: turn.turnId,
										...request,
									});
							},
						})
					: undefined,
			chat:
				accountActor && policy.personSent
					? workspaceChat({
							handTo: host.mayHandOff(turn.turnId)
								? async (tedi, note) => {
										const handOff = await host.handOffTarget(
											scope,
											accountActor.id,
											started?.tedi_id ?? null,
											tedi,
										);
										// A second call in the same turn replaces the first.
										host.store.put(`hand-off:${turn.turnId}`, {
											...handOff,
											note,
										});
										return handOff;
									}
								: undefined,
							destinations: async () => {
								const result = await host
									.chatDestinationService()
									.listChatDestinations({
										...scope,
										userId: accountActor.id,
									});
								if (result.status === "refused")
									throw new Error(result.message);
								return result.items;
							},
							// One card per target, also when the agent asks again.
							showMoveProposal: ({ targetWorkspaceId, reason }) => {
								const requestId = `${turn.conversationId}:move:${targetWorkspaceId}`;
								const shown = host.events
									.ofTurn(turn.turnId, "move.proposed")
									.some(
										(event) =>
											event.type === "move.proposed" &&
											event.requestId === requestId,
									);
								if (!shown)
									host.events.append(turn.conversationId, {
										type: "move.proposed",
										turnId: turn.turnId,
										requestId,
										conversationId: turn.conversationId,
										targetWorkspaceId,
										reason,
									});
							},
						})
					: undefined,
			chatSchedules:
				accountActor && policy.personSent && started
					? chatSchedules(
							host.store,
							{
								turnId: turn.turnId,
								conversationId: turn.conversationId,
								actorId: accountActor.id,
								tediId: started.tedi_id,
							},
							async (dueAt) => {
								await host.scheduleAlarm(dueAt);
								host.conversationRow(turn.conversationId);
							},
						)
					: undefined,
			compliance: staging
				? stagingCompliance
				: host.compliance.under({
						mode: policy.mode,
						computerReadsHeld: policy.shared,
						personSent: policy.personSent,
						approvalRequestId,
						commandAllowed: async (call) => {
							if (!machine || !accountActor) return false;
							const args = Array.isArray(call.args) ? call.args : [call.args];
							const rule = commandRuleScope(
								call.resource,
								call.operation,
								args,
							);
							if (
								!rule ||
								actionClass({
									...call,
									args,
									organizationId: scope.organizationId,
								}) === "always"
							)
								return false;
							const rules = new CommandRules(host.store);
							return (
								rules.has(accountActor.id, rule) &&
								(await machine.isOwn(rule.machine)) &&
								rules.has(accountActor.id, rule)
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
							const projection = host.activity.flushActivity();
							// The chat card comes from the local ledger. Publishing
							// the activity elsewhere must not delay asking the person.
							if (
								input.outcome === "needs_approval" &&
								(input.resource === TEDI_TOOL_RESOURCE ||
									(input.resource === "chat" &&
										input.operation === "cancelSchedule"))
							)
								trackWorkspaceWaitUntil(host.ctx, projection);
							else await projection;
							return record;
						},
						list: (query) => host.ledger.list(query),
						get: (id) => host.ledger.get(id),
						export: () => host.ledger.export(),
					},
			actor,
			source,
			scheduleRegistered: (run) => {
				host.store.put("activity-scope", scope);
				host.events.append(turn.conversationId, {
					type: "schedule.registered",
					turnId: turn.turnId,
					...run,
				});
			},
			web: createWebPort(host.store, turn.conversationId, host.webFetch()),
			showView: (view) => {
				const shown = host.viewsShown.get(turn.turnId) ?? 0;
				if (shown >= MAX_VIEWS_PER_TURN)
					throw new Error(`At most ${MAX_VIEWS_PER_TURN} views per answer`);
				host.viewsShown.set(turn.turnId, shown + 1);
				host.events.append(turn.conversationId, {
					type: "view.shown",
					turnId: turn.turnId,
					...view,
				});
			},
			showToolImages: (images) => {
				const shown = host.toolImagesShown.get(turn.turnId) ?? 0;
				const room = Math.max(0, MAX_TOOL_IMAGES_PER_TURN - shown);
				host.toolImagesShown.set(
					turn.turnId,
					shown + Math.min(room, images.length),
				);
				for (const image of images.slice(0, room))
					host.events.append(turn.conversationId, {
						type: "image.shown",
						turnId: turn.turnId,
						imageId: crypto.randomUUID(),
						...image,
					});
			},
			viewAppSlug: () => host.viewAppSlug(scope.organizationId),
			requestConnection,
		});
	}

	async function invokeBinding(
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
		const policy = await host.turnPolicy(scope, turn.turnId);
		if (!decided) host.stagedCalls.expireStaged(turn.conversationId);
		const draftWaits = (
			stepId: string,
			started: number,
			reason: string,
		): { ok: true; value: AppDraftWaiting } => {
			host.events.append(turn.conversationId, {
				type: "step.finished",
				turnId: turn.turnId,
				stepId,
				status: "ok",
				durationMs: Date.now() - started,
				summary: "Waiting for review on its card",
			});
			return { ok: true, value: { published: false, reason } };
		};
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
					host.store.put(`app-draft-card:${draft.proposalId}`, true);
					host.events.append(turn.conversationId, {
						type: "app_draft.staged",
						turnId: turn.turnId,
						draft,
					});
					// Waiting for a person on the card is an answer, not a failure.
					if (message.includes(APP_DRAFT_WAITS_FOR_CARD))
						return draftWaits(stepId, started, message);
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
				// The files an app asks to read, by title, for its card. A title
				// that cannot be read never hides that the app asks to read.
				const mayRead =
					binding === "apps" &&
					request &&
					typeof request === "object" &&
					"reads" in request
						? await host
								.dataPort(scope, turn.actor.kind)
								.readableFileTitles(request.reads)
								.catch(() => ["a file of this workspace"])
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
	}
	return { bindings, invokeBinding };
}
