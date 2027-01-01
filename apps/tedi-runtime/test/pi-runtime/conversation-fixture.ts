import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { tracing } from "cloudflare:workers";
import { createPiTelemetry } from "../../src/pi-telemetry";
import { CLOUDFLARE_AUTO_PROVIDER_METADATA_KEY } from "@tedix/workers-ai/auto-router-receipt";
import { assertAiRequestSize } from "../../src/ai-request-guard";
import { recordToolRead, refuseStaleWrite } from "../../src/read-evidence";
import { defineTask, type TaskId } from "@earendil-works/pi-durable";
import { type Message } from "@earendil-works/pi-ai";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import {
	ConversationFacet as ProductionConversationFacet,
	type ConversationParentPort,
} from "../../src/conversation-facet";
import type { ConversationTurnConfiguration } from "../../src/conversation-facet-configuration";
import { FacetDispatchJournal } from "../../src/facet-dispatch-journal";
import {
	type DelegatedTurnBudget,
	runWithDelegationDeadline,
} from "../../src/delegation-budget";

export const APPROVAL_TEST_COMMAND = "rm -rf /tmp/tedix-approval-fixture";

export interface ConversationStats {
	requests: number;
	effects: number;
	reservations: number;
	receipts: number;
	mode:
		| "text"
		| "tool"
		| "hung-tool"
		| "late-settle"
		| "stall"
		| "overflow"
		| "request-ceiling"
		| "empty"
		| "truncated"
		| "padded";
	cancelled: boolean;
	prompts: unknown[];
	toolChoices: unknown[];
	modelSteps?: unknown[];
}
const conversationStats = (): ConversationStats => ({
	requests: 0,
	effects: 0,
	reservations: 0,
	receipts: 0,
	mode: "text",
	cancelled: false,
	prompts: [],
	toolChoices: [],
});
const SettingsProbeTask = defineTask<
	null,
	{ phase: "sample" },
	{ reserveTokens: number; keepRecentTokens: number; backgroundTokens: number }
>({
	name: "fixture.settings-probe",
	version: 1,
	initial: () => ({ phase: "sample" }),
	phases: {
		sample: async (_task, runtime, context) => {
			const { reserveTokens, keepRecentTokens, backgroundTokens } =
				runtime.settings.compaction;
			await runtime.commit(
				() => ({
					status: "terminal",
					outcome: {
						status: "completed",
						result: { reserveTokens, keepRecentTokens, backgroundTokens },
					},
				}),
				context,
			);
		},
	},
	abort: async (_task, runtime, context) => {
		await runtime.commit(
			() => ({
				status: "terminal",
				outcome: { status: "aborted", reason: "probe cancelled" },
			}),
			context,
		);
	},
});
export class PiConversationFixture extends ProductionConversationFacet {
	private readonly settingsErrors: string[] = [];
	private wakeProbeGate: Promise<void> = Promise.resolve();
	private releaseWakeProbeGate?: () => void;
	private wakeProbeIds?: { active: TaskId<null>; sleeping: TaskId<null> };
	private readonly wakeProbeTask = defineTask<
		{ mode: "active" | "sleep"; until: number },
		{ phase: "start" | "resume" },
		null
	>({
		name: "fixture.concurrent-wake",
		version: 1,
		initial: () => ({ phase: "start" }),
		phases: {
			start: async (task, runtime, context) => {
				if (task.input.mode === "sleep") {
					await runtime.sleepUntil(
						task.input.until,
						{ phase: "resume" },
						context,
					);
					return;
				}
				await this.wakeProbeGate;
				await runtime.commit(
					() => ({
						status: "terminal",
						outcome: { status: "completed", result: null },
					}),
					context,
				);
			},
			resume: async (_task, runtime, context) => {
				await this.ctx.storage.put(
					"fixture:wake-resumptions",
					((await this.ctx.storage.get<number>("fixture:wake-resumptions")) ??
						0) + 1,
				);
				await runtime.commit(
					() => ({
						status: "terminal",
						outcome: { status: "completed", result: null },
					}),
					context,
				);
			},
		},
		abort: async (_task, runtime, context) => {
			await runtime.commit(
				() => ({ status: "terminal", outcome: { status: "aborted" } }),
				context,
			);
		},
	});
	async beginConcurrentWakeProbe(until: number) {
		this.wakeProbeGate = new Promise((resolve) => {
			this.releaseWakeProbeGate = resolve;
		});
		const pi = await this.piHarness.pi();
		const conversation = await this.nativeConversation();
		this.wakeProbeIds = await pi.commit(
			async (tx) => ({
				active: await tx.createTask(
					this.wakeProbeTask,
					{ mode: "active" as const, until },
					{
						conversationId: conversation.id,
						ownership: { kind: "conversation" },
					},
				),
				sleeping: await tx.createTask(
					this.wakeProbeTask,
					{ mode: "sleep" as const, until },
					{
						conversationId: conversation.id,
						ownership: { kind: "conversation" },
					},
				),
			}),
			BACKGROUND_CONTEXT,
		);
	}
	async concurrentWakeSnapshot() {
		if (!this.wakeProbeIds) throw new Error("Wake probe not started");
		const storage = await this.piHarness.storage();
		const active = await storage.task(
			this.wakeProbeIds.active,
			BACKGROUND_CONTEXT,
		);
		const sleeping = await storage.task(
			this.wakeProbeIds.sleeping,
			BACKGROUND_CONTEXT,
		);
		return {
			active: active?.state.status,
			sleeping: sleeping?.state.status,
			resumptions:
				(await this.ctx.storage.get<number>("fixture:wake-resumptions")) ?? 0,
		};
	}
	async finishConcurrentWakeProbe() {
		this.releaseWakeProbeGate?.();
		if (!this.wakeProbeIds) return;
		const pi = await this.piHarness.pi();
		await Promise.all([
			pi.waitForTask(this.wakeProbeIds.active, BACKGROUND_CONTEXT),
			pi.waitForTask(this.wakeProbeIds.sleeping, BACKGROUND_CONTEXT),
		]);
	}
	private readonly traceSpans: Array<{
		name: string;
		attributes: Record<string, string | number | boolean>;
	}> = [];
	protected override piTelemetry() {
		return createPiTelemetry((name, run) =>
			tracing.enterSpan(name, async (span) => {
				const row = {
					name,
					attributes: {} as Record<string, string | number | boolean>,
				};
				if (this.traceSpans.length < 256) this.traceSpans.push(row);
				return run({
					setAttribute(key, value) {
						row.attributes[key] = value;
						return span.setAttribute(key, value);
					},
				});
			}),
		);
	}
	async nativeTraceSpans() {
		return this.traceSpans;
	}
	protected override async piExtension() {
		const extension = await super.piExtension();
		return {
			...extension,
			tasks: [
				...(extension.tasks ?? []),
				SettingsProbeTask,
				this.wakeProbeTask,
			],
		};
	}
	async nativeCompactionSettings() {
		const pi = await this.piHarness.pi();
		const conversation = await this.nativeConversation();
		const taskId = await pi.commit(
			(tx) =>
				tx.createTask(SettingsProbeTask, null, {
					conversationId: conversation.id,
					ownership: { kind: "conversation" },
				}),
			BACKGROUND_CONTEXT,
		);
		const task = await pi.waitForTask(taskId, BACKGROUND_CONTEXT);
		if (task.state.outcome.status !== "completed")
			throw new Error("Settings probe failed");
		return task.state.outcome.result;
	}
	protected override async facetAdmissionCustody(
		_runId: string,
		_sessionKey: string,
	): Promise<import("../../src/pi-facet-admission").FacetAdmissionResponse> {
		return { enabled: false as const };
	}
	private readonly dispatch = new FacetDispatchJournal(this.ctx.storage);
	private async stats() {
		return (
			(await this.ctx.storage.get<ConversationStats>("fixture:stats")) ??
			conversationStats()
		);
	}
	protected async parent(): Promise<ConversationParentPort> {
		return {
			recordModelFallback: async () => {
				throw new Error("Fixture model fallback requires an explicit ledger");
			},
			facetToolApprovalDecision: async ({ tool }) => ({
				autoApprove: false,
				critical: tool === "exec",
			}),
			noteRefusedApproval: async () => {},
			assertChatTurnActive: async () => {
				if ((await this.stats()).cancelled)
					throw new Error("fixture authority cancelled");
			},
			enrollFacetDispatchRun: async (runId) => {
				await this.dispatch.enroll(runId);
			},
			reservePiStep: async (input) => {
				const stats = await this.stats();
				if (stats.cancelled) throw new Error("fixture authority cancelled");
				await this.ctx.storage.put("fixture:stats", {
					...stats,
					reservations: stats.reservations + 1,
				});
			},
			recordPiStep: async (input) => {
				const stats = await this.stats();
				await this.ctx.storage.put("fixture:stats", {
					...stats,
					receipts: stats.receipts + 1,
				});
			},
			reconcileFacetToolEffect: async (runId, toolCallId) =>
				this.dispatch.returned(runId, toolCallId),
			recordFacetModelStep: async (input) => {
				const stats = await this.stats();
				await this.ctx.storage.put("fixture:stats", {
					...stats,
					modelSteps: [...(stats.modelSteps ?? []), input.payload],
				});
				// The answer is complete, and the deadline passes before the turn settles.
				if (stats.mode === "late-settle")
					await new Promise((resolve) =>
						setTimeout(
							resolve,
							(this.state.delegationBudget?.deadlineAt ?? 0) - Date.now() + 5,
						),
					);
			},
			executeFacetTool: async (input) => {
				if ((await this.stats()).cancelled)
					throw new Error("fixture authority cancelled");
				if (!(await this.dispatch.claim(input, true)))
					throw new Error("fixture duplicate effect rejected");
				const stats = await this.stats();
				await this.ctx.storage.put("fixture:stats", {
					...stats,
					effects: stats.effects + 1,
				});
				if (stats.mode === "hung-tool")
					await runWithDelegationDeadline(
						input.deadlineAt,
						() => new Promise(() => {}),
					).catch(() => undefined);
				await this.dispatch.markReturned(input, "completed");
				return { ok: true };
			},
		};
	}
	protected override piSettings() {
		try {
			return super.piSettings();
		} catch (error) {
			this.settingsErrors.push(String(error));
			throw error;
		}
	}
	protected selectModelForTurn() {
		// Preserve production rejection before turn configuration loads the catalog.
		if (!this.state.modelCatalog) super.selectModelForTurn();
		return {
			model: this.conversationModel(),
			identity: this.state.modelRef?.startsWith("azure-openai/")
				? {
						provider: "azure-openai" as const,
						model: this.state.modelRef.slice("azure-openai/".length),
					}
				: { provider: "workers-ai" as const, model: "@cf/test" },
		};
	}
	private readonly stalledRequest = Promise.withResolvers<void>();
	async waitForStalledRequest() {
		await this.stalledRequest.promise;
	}
	private conversationModel(): LanguageModelV3 {
		return {
			specificationVersion: "v3",
			provider: "test",
			modelId: "native-facet",
			supportedUrls: {},
			doGenerate: async () => {
				throw new Error("stream only");
			},
			doStream: async (options) => {
				const stats = await this.stats();
				const request = stats.requests + 1;
				await this.ctx.storage.put("fixture:stats", {
					...stats,
					requests: request,
					prompts: [
						...stats.prompts,
						JSON.parse(JSON.stringify(options.prompt)) as unknown,
					],
					toolChoices: [...stats.toolChoices, options.toolChoice ?? null],
				});
				if (stats.mode === "request-ceiling")
					assertAiRequestSize(JSON.stringify({ messages: options.prompt }));
				let lastUser = -1;
				options.prompt.forEach((message, index) => {
					if (message.role === "user") lastUser = index;
				});
				const tool =
					(stats.mode === "tool" || stats.mode === "hung-tool") &&
					options.toolChoice?.type !== "none" &&
					!options.prompt
						.slice(lastUser + 1)
						.some((message) => message.role === "tool");
				return {
					stream: new ReadableStream({
						start: (controller) => {
							if (stats.mode === "overflow" && request === 2) {
								controller.error(new Error("input is too long"));
								return;
							}
							if (stats.mode === "stall") {
								this.stalledRequest.resolve();
								controller.enqueue({ type: "text-start", id: "text" });
								controller.enqueue({
									type: "text-delta",
									id: "text",
									delta: "partial",
								});
								options.abortSignal?.addEventListener(
									"abort",
									() => controller.error(options.abortSignal?.reason),
									{ once: true },
								);
								return;
							}
							if (tool) {
								const command = this.state.toolDescriptors.some(
									(descriptor) => descriptor.name === "exec",
								);
								controller.enqueue({
									type: "tool-call",
									toolCallId: `fixture-call:${this.state.runId}`,
									toolName: command ? "exec" : "fixture_effect",
									input: JSON.stringify(
										command ? { command: APPROVAL_TEST_COMMAND } : {},
									),
								});
							} else if (stats.mode !== "empty" || request !== 1) {
								controller.enqueue({ type: "text-start", id: "text" });
								controller.enqueue({
									type: "text-delta",
									id: "text",
									delta:
										stats.mode === "padded"
											? `  owned answer ${request}\n `
											: `owned answer ${request}`,
								});
								controller.enqueue({ type: "text-end", id: "text" });
							}
							controller.enqueue({
								type: "finish",
								finishReason: {
									unified:
										stats.mode === "truncated" && request === 1
											? "length"
											: tool
												? "tool-calls"
												: "stop",
									raw: tool ? "tool-calls" : "stop",
								},
								usage: {
									inputTokens: {
										total: 2,
										noCache: 2,
										cacheRead: 0,
										cacheWrite: 0,
									},
									outputTokens: { total: 3, text: 3, reasoning: 0 },
								},
								// Auto Router routing receipt, as packages/workers-ai attaches it.
								providerMetadata: {
									[CLOUDFLARE_AUTO_PROVIDER_METADATA_KEY]: {
										routedModel: "@cf/routed-test",
										routingReason: "fixture-route",
										routingDecisionId: "decision-1",
									},
								},
							});
							controller.close();
						},
					}),
				};
			},
		};
	}
	protected summarizeCompaction(
		messages: ReadonlyArray<{ role: "user" | "assistant"; content: string }>,
	): Promise<string | null> {
		return this.ctx.storage
			.put("fixture:summary-input", messages)
			.then(() => "Fixture retained summary");
	}
	async seedReadEvidenceFixture() {
		recordToolRead(
			"pi-compaction-check",
			"read",
			undefined,
			{ path: "/compaction-proof.txt" },
			{ content: "retained" },
		);
		return (
			refuseStaleWrite("pi-compaction-check", "write", undefined, {
				path: "/compaction-proof.txt",
			}) === null
		);
	}
	async staleReadEvidenceFixture() {
		return JSON.stringify(
			refuseStaleWrite("pi-compaction-check", "write", undefined, {
				path: "/compaction-proof.txt",
			}),
		);
	}

	async compactFixture() {
		const context = BACKGROUND_CONTEXT;
		const conversation = await this.nativeConversation();
		const task = await conversation.compact(undefined, context);
		return JSON.stringify(
			await (await this.piHarness.pi()).waitForTask(task, context),
		);
	}
	async seedCompactionEntries(
		count = 32,
		offset = 0,
		crossingToolGroup = false,
		rowLength = 4000,
	) {
		const context = BACKGROUND_CONTEXT;
		const conversation = await this.nativeConversation();
		const history = crossingToolGroup
			? (await conversation.context(context)).entries.flatMap(
					(entry) => entry.model ?? [],
				)
			: [];
		const call = history.find(
			(message) =>
				message.role === "assistant" &&
				message.content.some((block) => block.type === "toolCall"),
		);
		const result = history.find((message) => message.role === "toolResult");
		for (let index = offset; index < offset + count; index++) {
			let model: Message[] = [
				{
					role: "user",
					content: `retained-row-${index}:` + "x".repeat(rowLength),
					timestamp: index,
				},
			];
			if (crossingToolGroup && index === 11 && call?.role === "assistant") {
				model = [
					{
						...call,
						content: call.content.map((block) =>
							block.type === "toolCall"
								? { ...block, id: "boundary-call" }
								: block,
						),
					},
				];
			}
			if (crossingToolGroup && index === 12 && result?.role === "toolResult") {
				model = [{ ...result, toolCallId: "boundary-call" }];
			}
			const submitted = await conversation.submit(
				{
					type: "write",
					requestId: `seed:${index}`,
					entry: {
						kind: "fixture.history",
						model,
					},
				},
				context,
			);
			await submitted.wait(context);
		}
	}
	async summaryFixture() {
		return JSON.stringify(await this.ctx.storage.get("fixture:summary-input"));
	}
	async headFixture() {
		return JSON.stringify(await this.ctx.storage.get("pi-protected-head:v1"));
	}
	async failureMessages() {
		const context = BACKGROUND_CONTEXT;
		return JSON.stringify(
			(await (await this.nativeConversation()).context(context)).messages
				.filter((message) => message.role === "assistant")
				.map((message) => ({
					stopReason: message.stopReason,
					error: message.errorMessage,
				})),
		);
	}
	async historyJson() {
		return JSON.stringify(await this.historyMessages());
	}
	private fullTranscriptReads = 0;
	override async nativePiSession() {
		const session = await super.nativePiSession();
		const messages = session.messages.bind(session);
		session.messages = () => {
			this.fullTranscriptReads++;
			return messages();
		};
		return session;
	}
	async transcriptReads() {
		return this.fullTranscriptReads;
	}
	async setup(mode: ConversationStats["mode"]) {
		await this.ctx.storage.put("fixture:stats", {
			...(await this.stats()),
			mode,
		});
	}
	async recoveryFixture() {
		return JSON.stringify({
			budgets: Array.from(
				(
					await this.ctx.storage.list({ prefix: "pi-cold-resume-budget:v1:" })
				).values(),
			),
			blocked: this.state.recoveryBlockedRunId ?? null,
		});
	}
	async recoveryKeysFixture(runId: string) {
		const keys: string[] = [];
		for (const prefix of [
			`pi-recovery-budget:v1:${runId}`,
			`pi-recovery-incident-created:v1:${runId}`,
			`pi-cold-resume-budget:v1:${runId}:`,
		])
			keys.push(...(await this.ctx.storage.list({ prefix })).keys());
		return keys;
	}
	async storedSteeringKeys() {
		return [
			...(await this.ctx.storage.list({ prefix: "run-steering:" })).keys(),
		];
	}
	async inspectFixture() {
		return JSON.stringify({
			stats: await this.stats(),
			settingsErrors: this.settingsErrors,
			state: this.state,
			pending:
				(await this.ctx.storage.get("pi-facet-pending-submission")) ?? null,
		});
	}
	configuration(
		runId: string,
		approval = false,
		maxSteps: number | null = null,
	): ConversationTurnConfiguration {
		return {
			system: "Fixture system",
			modelRef: null,
			adaptiveRouting: null,
			aigMetadata: {
				source: "fixture",
				orgId: "fixture-org",
				tediId: "fixture-tedi",
			},
			sessionKey: "fixture-session",
			runId,
			maxSteps,
			toolDescriptors:
				approval || this.state.toolDescriptors.length > 0
					? [
							{
								name: "fixture_effect",
								description: "Durable test effect",
								inputSchema: {
									type: "object",
									properties: {},
									additionalProperties: false,
								},
								needsApproval: approval,
							},
						]
					: [],
		};
	}
	async turn(
		id: string,
		input: {
			approval?: boolean;
			approvalCommand?: boolean;
			modelRef?: string;
			maxSteps?: number;
			freshHistory?: boolean;
			delegationBudget?: DelegatedTurnBudget;
		} = {},
		deadlineAt?: number,
	) {
		return this.runConfiguredConversationTurn(
			{
				text: `input ${id}`,
				durableSubmissionId: id,
				freshHistory: input.freshHistory,
				configuration: {
					...this.configuration(id, input.approval, input.maxSteps ?? null),
					...(input.approvalCommand
						? {
								stopForApproval: true,
								toolDescriptors: [
									{
										name: "exec",
										description: "Execute a test command",
										inputSchema: {
											type: "object",
											properties: { command: { type: "string" } },
											required: ["command"],
										},
										needsApproval: false,
									},
								],
							}
						: {}),
					modelRef: input.modelRef ?? null,
					delegationBudget: input.delegationBudget,
				},
			},
			deadlineAt,
		);
	}
	async streamTurn(
		id: string,
		approval = false,
		maxSteps: number | null = null,
	) {
		return this.streamConfiguredConversationTurn({
			text: `input ${id}`,
			durableSubmissionId: id,
			configuration: this.configuration(id, approval, maxSteps),
		});
	}
	async regenerate(originalId: string, newId: string) {
		return this.runConfiguredConversationTurn({
			text: `input ${originalId}`,
			durableSubmissionId: newId,
			regenerationOf: originalId,
			originalUiMessage: {
				id: `ui:${originalId}`,
				role: "user",
				parts: [{ type: "text", text: `authored ${originalId}` }],
			},
			configuration: this.configuration(newId),
		});
	}
	async enableFacetTool() {
		this.setState({
			...this.state,
			toolDescriptors: [
				{
					name: "fixture_effect",
					description: "Durable test effect",
					inputSchema: {
						type: "object",
						properties: {},
						additionalProperties: false,
					},
				},
			],
		});
	}
	async cancelFixture() {
		await this.ctx.storage.put("fixture:stats", {
			...(await this.stats()),
			cancelled: true,
		});
		await this.cancelPiTurn();
	}
}
