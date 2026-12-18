import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	handleSessionObjectivePilot,
	SESSION_OBJECTIVE_PILOT_PATH,
} from "../../src/session-objective-pilot";
import {
	handleTelegramSecretPilot,
	TELEGRAM_SECRET_PILOT_PATH,
} from "../../src/telegram-secret-pilot";
import {
	handlePrivateDelegationCheck,
	PRIVATE_DELEGATION_CHECK_PATH,
} from "../../src/private-delegation-check";
export {
	DurableCodeRecoveryFixture,
	RecoveryRuntimeFixture as CodemodeRuntime,
} from "./durable-codemode-recovery-fixture";
export { ComputerTurnFixture } from "./computer-turn-fixture";
export { KernelWakeFixture } from "./kernel-wake-fixture";
export { WorkflowCallbackFixture } from "./workflow-callback-fixture";
export {
	TurnAdmissionFixture,
	TurnAdmissionWorkflowFixture,
} from "./turn-admission-fixture";
export { RegistryRestoreFixture } from "./registry-restore-fixture";
export { PiPlatformFixture } from "./platform-fixtures";
import { PiStorageFixture as ActualPiStorageFixture } from "./storage-fixture";
export class PiStorageFixture extends ActualPiStorageFixture {
	protected override facetAdmissionClassName() {
		return null;
	}
	protected override async facetAdmissionCustody(
		_runId: string,
		_sessionKey: string,
	): Promise<import("../../src/pi-facet-admission").FacetAdmissionResponse> {
		return { enabled: false as const };
	}
}
import { PiFacetMediaFixture as ActualPiFacetMediaFixture } from "./media-fixture";
export class PiFacetMediaFixture extends ActualPiFacetMediaFixture {
	protected override async facetAdmissionCustody(
		_runId: string,
		_sessionKey: string,
	): Promise<import("../../src/pi-facet-admission").FacetAdmissionResponse> {
		return { enabled: false as const };
	}
}
export { TediComputerWorkspaceDO } from "../../src/computer-workspace-do";
export { WorkspaceServiceProxy } from "@cloudflare/computer";
import { Agent } from "agents";
import { PiHarness } from "agents/harness/pi";
import {
	Harness,
	createRegistry,
	defineExtension,
	defineTool,
} from "@earendil-works/pi-durable";
import { createModels, type Api, type Model } from "@earendil-works/pi-ai";
import { obj } from "@earendil-works/pi-schema";
import { createTedixPiProvider } from "../../src/pi-model";
import type { LanguageModelV3 } from "@ai-sdk/provider";

const model: Model<Api> = {
	id: "test",
	name: "Test",
	provider: "tedix",
	api: "openai-completions",
	baseUrl: "",
	input: ["text"],
	reasoning: false,
	contextWindow: 8192,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
interface State {
	requests: number;
	reservations: number;
	receipts: number;
	blocked: boolean;
	effects: number;
	toolMode: boolean;
	stall: boolean;
}
export class PiRuntimeFixture extends Agent<Cloudflare.Env, State> {
	private pilotInstanceId?: string;
	override onRequest(request: Request) {
		const { pathname } = new URL(request.url);
		if (pathname === TELEGRAM_SECRET_PILOT_PATH)
			return handleTelegramSecretPilot(request, this.ctx, {
				SECRETS_MASTER_KEY: request.headers.get("X-Fixture-Master-Key"),
				TELEGRAM_SECRET_PILOT: "fixture-org:fixture-tedi",
			});
		if (pathname === PRIVATE_DELEGATION_CHECK_PATH)
			return handlePrivateDelegationCheck(request, this.ctx, {
				SECRETS_MASTER_KEY: "pi-native-fixture-token",
				GIT_SHA: "fixture-sha",
			});
		if (pathname !== SESSION_OBJECTIVE_PILOT_PATH)
			return super.onRequest(request);
		return handleSessionObjectivePilot(
			request,
			this.ctx,
			{ ...this.env, SESSION_OBJECTIVE_PILOT: "fixture-org:fixture-tedi" },
			() => (this.pilotInstanceId ??= crypto.randomUUID()),
		);
	}

	initialState: State = {
		requests: 0,
		reservations: 0,
		receipts: 0,
		blocked: false,
		effects: 0,
		toolMode: false,
		stall: false,
	};
	private readonly native = new PiHarness({
		defaults: { model },
		harness: async ({ storage, context }) => {
			const models = createModels();
			models.setProvider(
				createTedixPiProvider({
					catalog: () => [model],
					resolveModel: () => this.model(),
					prepare: async () => {
						if (this.state.blocked) throw new Error("authority revoked");
						this.setState({
							...this.state,
							reservations: this.state.reservations + 1,
						});
						return { receipt: crypto.randomUUID() };
					},
					settled: async (receipt, _message, measurement) => {
						if (!receipt || !measurement.usage)
							throw new Error("usage receipt unavailable");
						this.setState({ ...this.state, receipts: this.state.receipts + 1 });
					},
				}),
			);
			const registry = createRegistry();
			registry.install(this.toolExtension);
			return Harness.open(
				storage,
				{
					models,
					registry,
					settings: { retry: { enabled: false, maxRetries: 0 } },
				},
				context,
			);
		},
	});
	constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
		super(ctx, env);
		this.lifecycle.use(this.native);
	}
	private readonly tool = defineTool({
		name: "fixture_effect",
		description: "One durable effect",
		parameters: obj({}),
		replay: "unsafe",
		execute: async () => {
			this.setState({ ...this.state, effects: this.state.effects + 1 });
			return { output: [{ type: "text", text: "effect recorded" }] };
		},
	});
	private readonly toolExtension = defineExtension({
		name: "fixture",
		tools: [this.tool],
	});
	async enableTool() {
		this.setState({ ...this.state, toolMode: true });
		const pi = await this.native.pi();
		const context = BACKGROUND_CONTEXT;
		const conversation = await pi.conversation(
			1 as Parameters<typeof pi.conversation>[0],
			context,
		);
		if (!conversation) throw new Error("missing fixture session");
		await conversation.configure(
			{ extensions: [this.toolExtension], tools: [this.tool] },
			context,
		);
	}
	private model(): LanguageModelV3 {
		return {
			specificationVersion: "v3",
			provider: "test",
			modelId: "test",
			supportedUrls: {},
			doGenerate: async () => {
				throw new Error("stream only");
			},
			doStream: async (options) => {
				this.setState({ ...this.state, requests: this.state.requests + 1 });
				const stall = this.state.stall;
				const callTool =
					this.state.toolMode &&
					!options.prompt.some((message) => message.role === "tool");
				return {
					stream: new ReadableStream({
						start(controller) {
							if (callTool) {
								controller.enqueue({
									type: "tool-call",
									toolCallId: "exact-effect",
									toolName: "fixture_effect",
									input: "{}",
								});
								controller.enqueue({
									type: "finish",
									finishReason: { unified: "tool-calls", raw: "tool-calls" },
									usage: {
										inputTokens: {
											total: 2,
											noCache: 2,
											cacheRead: 0,
											cacheWrite: 0,
										},
										outputTokens: { total: 3, text: 3, reasoning: 0 },
									},
								});
								controller.close();
								return;
							}
							if (stall) {
								controller.enqueue({ type: "text-start", id: "t" });
								controller.enqueue({
									type: "text-delta",
									id: "t",
									delta: "partial",
								});
								return;
							}
							controller.enqueue({ type: "text-start", id: "t" });
							controller.enqueue({
								type: "text-delta",
								id: "t",
								delta: "native Pi answer",
							});
							controller.enqueue({ type: "text-end", id: "t" });
							controller.enqueue({
								type: "finish",
								finishReason: { unified: "stop", raw: "stop" },
								usage: {
									inputTokens: {
										total: 2,
										noCache: 2,
										cacheRead: 0,
										cacheWrite: 0,
									},
									outputTokens: { total: 3, text: 3, reasoning: 0 },
								},
							});
							controller.close();
						},
					}),
				};
			},
		};
	}
	async submit(id: string) {
		return JSON.stringify(
			await this.native.submit("hello", { operationId: id }),
		);
	}
	async wait(id: string) {
		return JSON.stringify(await this.native.wait(id));
	}
	async inspect() {
		return this.state;
	}
	async stallRequest() {
		this.setState({ ...this.state, stall: true });
	}
	async allowRestart() {
		this.setState({ ...this.state, stall: false });
	}
	async revoke() {
		this.setState({ ...this.state, blocked: true });
	}
}
export default {
	fetch() {
		return new Response("Pi runtime fixture");
	},
};

export { PiConversationFixture } from "./conversation-fixture";
export { ConversationFacet } from "./conversation-facet";
export { PiJudgeFixture, PiSynthesisFixture } from "./evaluation-fixtures";
export { PiAdmissionParentFixture } from "./admission-parent-fixture";
