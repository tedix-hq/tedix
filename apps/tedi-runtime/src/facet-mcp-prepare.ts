import { automationBrowserSignIn } from "./automation-browser-sign-in";
import { computerWorkspaceScope } from "./computer-workspace-scope";
import { coreMemoryPromptBlock } from "./core-memory-prompt";
import {
	preflightDelegationTools,
	assertNativeResearchCheckout,
} from "./delegation-preflight";
import { repositoryFeedbackWaitTools } from "./facet-mcp-feedback-wait";
import { facetMcpRunTools } from "./facet-mcp-run-tools";
import {
	resolveFacetMcpRuntime,
	runFacetMcpPreflightCode,
} from "./facet-mcp-runtime-sync";
import { facetMcpSystemPrompt } from "./facet-mcp-system-prompt";
import { facetMcpToolSurface } from "./facet-mcp-tool-surface";
import type {
	McpFacetTurnInput,
	McpFacetTurnSetup,
} from "./facet-mcp-turn-input";
import { facetTurnBudgetClass } from "./inference-guardrails";
import { noFundsTurnTools } from "./no-funds-turn";
import type { RuntimeFacetTurnsHost } from "./runtime-facet-turns";
import type { ActiveTurnBinding } from "./runtime-state";
import { turnSignInUserId } from "./turn-trigger";
import { captureWorkstationTurnContext } from "./workstation-turn-context";

export const facetMcpPrepare = {
	/**
	 * Facet-per-conversation MCP/mesh turn: run a
	 * `run_tedi_turn`/mesh turn on its OWN Pi facet instead of the parent's
	 * bespoke multi-session model loop. One facet per conversation (name =
	 * sanitized session key) — per-facet session tree/queue gives structural
	 * session isolation and concurrent admission; the parent keeps the
	 * canonical harness appends, run events, and the deterministic runId dedup
	 * contract, and serves the turn's real tools through the per-runId proxy
	 * registry. Any facet error surfaces as a normal turn error —
	 * never a dropped turn.
	 */
	/**
	 * Shared MCP-surface facet-turn setup — tools, system prompt, and turn
	 * binding — used by the durable `runFacetWorkflowTurn` path, so the two surfaces can
	 * never diverge on tool surface or cognition injection again (the
	 * divergence class the adoption review kept finding). Threads `workItemId`
	 * for Home-delegated turns, mirroring the retired `prepareChatContext`.
	 *
	 * Cognitive addenda (matched compiled directives + brain digest + skill
	 * guidance) are injected exactly as on `beforeTurn`/the other facet paths,
	 * session-key-gated.
	 */
	async prepareMcpFacetTurn(
		this: RuntimeFacetTurnsHost,
		input: McpFacetTurnInput,
	): Promise<McpFacetTurnSetup> {
		// Work attribution belongs to dispatch, independently of gateway availability.
		const computerTurnContext = captureWorkstationTurnContext(input);
		if (Boolean(input.workItemId) !== Boolean(input.homeRunId)) {
			throw new Error("Incomplete Home-supervised MCP authority context");
		}
		const supervised = Boolean(input.workItemId && input.homeRunId);
		const scheduledMaintenance =
			!input.executionRestriction &&
			facetTurnBudgetClass(input) === "maintenance_cycle";
		if (
			supervised &&
			input.executionSurface === "native" &&
			input.capabilityPlan?.requiredCapabilities.includes("repository.read")
		) {
			assertNativeResearchCheckout(
				input.capabilityPlan,
				await this.computerEnvironment(
					computerWorkspaceScope(input),
					computerTurnContext,
				).selected(),
			);
		}
		// Start-up reads that do not depend on each other run together: the
		// platform client resolves while the MCP runtime syncs, and memory and
		// skill recall run beside the delegation preflight. Only the preflight
		// waits for the sync whose credential it uses.
		const setupStartedAt = Date.now();
		let platformMs = 0;
		const platformPromise = this.getPlatformClient().then((client) => {
			platformMs = Date.now() - setupStartedAt;
			return client;
		});
		platformPromise.catch(() => undefined);
		const signInUserId = turnSignInUserId(input);
		const cronTool = this.cronAiTool(
			input.sessionKey,
			// A schedule a schedule writes belongs to nobody.
			input.trustedInstructionOrigin ? undefined : signInUserId,
		);
		const preflightRequired = Boolean(
			supervised && input.capabilityPlan && !input.executionRestriction,
		);
		const mcp = await resolveFacetMcpRuntime(this, input, {
			supervised,
			preflightRequired,
		});
		const { mcpRuntime, isolatedRequest } = mcp;
		const platform = await platformPromise;
		const automationSignIn = platform
			? await automationBrowserSignIn(
					this.env,
					{
						orgId: this.state.orgId,
						tediId: this.state.tediId,
					},
					input,
				)
			: undefined;
		const turnBinding: ActiveTurnBinding | null =
			platform && (mcpRuntime || automationSignIn)
				? {
						platform,
						conversationId: input.conversationId,
						runId: input.runId,
						// The conversation a detached command's completion wake lands
						// back in; a delegated-run computer scope is keyed by Work Item,
						// so the session key exists nowhere else at tool-call time.
						sessionKey: input.sessionKey,
						traceId: input.traceId ?? input.runId,
						...(input.workItemId ? { workItemId: input.workItemId } : {}),
						...(input.homeRunId ? { homeRunId: input.homeRunId } : {}),
						...(signInUserId ? { signInUserId } : {}),
						...(automationSignIn ? { automationSignIn } : {}),
					}
				: null;
		// Memory and skill recall need only the platform client and the turn's
		// telemetry binding. Building the tool surface below is synchronous and
		// can hold the isolate for seconds; a recall started before it has its
		// request timeouts expire while nothing is dispatched. Start early only
		// when the preflight awaits the network and recall can overlap it.
		let addendaStartedAt = Date.now();
		const startAddenda = () => {
			addendaStartedAt = Date.now();
			const addenda = input.toolsOnly
				? null
				: this.cognitiveAddenda(
						input.sessionKey,
						input.userMessage,
						turnBinding,
						Boolean(input.executionRestriction),
						input.homeWorkOrder === true,
						Boolean(input.personChatConversationId),
						scheduledMaintenance
							? "maintenance"
							: input.freshHistory || automationSignIn
								? "fresh"
								: "conversation",
					);
			addenda?.catch(() => undefined);
			// Read beside the addenda so it adds no wait of its own. Trusted turns
			// only; see `coreMemoryPromptBlock`.
			const coreMemory = input.toolsOnly
				? ""
				: coreMemoryPromptBlock({
						trust: input.trust ?? "trusted",
						sessionKey: input.sessionKey,
						tediId: this.state.tediId,
						getPlatform: () => this.getPlatformClient(),
					});
			return { addenda, coreMemory };
		};
		let recall = preflightRequired ? startAddenda() : null;
		const preflightStartedAt = Date.now();
		const requiredSchemas = preflightRequired
			? await preflightDelegationTools(input.capabilityPlan, (code) =>
					runFacetMcpPreflightCode(mcp, code),
				)
			: [];
		const preflightMs = Date.now() - preflightStartedAt;
		if (mcpRuntime && platform) {
			mcpRuntime.bindTurn({
				platform,
				conversationId: input.conversationId,
				runId: input.runId,
				traceId: input.traceId ?? input.runId,
				workItemId: input.workItemId,
			});
			platform.setEpisodeTrace(input.traceId ?? input.runId);
		}
		const computerScope = computerWorkspaceScope(input);
		const pickedInChat = supervised && Boolean(input.personChatConversationId);
		const delegatedOnly = supervised && !pickedInChat;
		const runTools = await facetMcpRunTools(this, input, {
			delegatedOnly,
			pickedInChat,
		});
		const tools = facetMcpToolSurface(this, input, {
			supervised,
			pickedInChat,
			delegatedOnly,
			mcpRuntime,
			turnBinding,
			runTools,
			cronTool,
			computerScope,
			computerTurnContext,
		});
		Object.assign(
			tools,
			repositoryFeedbackWaitTools(this, input, {
				supervised,
				hasOpenComputer: Boolean(tools.open_computer),
				computerScope,
				computerTurnContext,
			}),
		);
		if (input.toolsOnly)
			return {
				tools: input.executionRestriction
					? {}
					: noFundsTurnTools(tools, input.noFunds),
				system: "",
				turnBinding,
			};
		recall ??= startAddenda();
		const [addenda, coreMemory] = await Promise.all([
			recall.addenda ?? "",
			recall.coreMemory,
		]);
		const addendaMs = Date.now() - addendaStartedAt;
		console.log("[mcp-facet] turn setup", {
			runId: input.runId,
			supervised,
			platformMs,
			mcpSyncMs: mcp.syncMs,
			preflightMs,
			addendaMs,
			setupMs: Date.now() - setupStartedAt,
		});
		return {
			tools: input.executionRestriction
				? {}
				: noFundsTurnTools(tools, input.noFunds),
			...facetMcpSystemPrompt(input, {
				tediSystemPrompt: this.state.systemPrompt,
				mcpRuntime,
				tools,
				supervised,
				isolatedRequest,
				scheduledMaintenance,
				requiredSchemas,
				coreMemory,
				addenda,
			}),
			turnBinding,
		};
	},
};
