import { coreDb, coreQueryDb } from "@tedix/db/core-store/scope";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { operatorRecordTools } from "./operator-record-tools";
import { hasOperatorRecordPlan } from "@tedix/api-contract/schemas/operator-records";
import { type ExecutionSurface } from "@tedix/api-contract/schemas/execution-evidence";
import type { DelegationAuthorityEnvelope } from "@tedix/api-contract/schemas/kernel-delegation";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import {
	REPOSITORY_FEEDBACK_WAIT_MS,
	REPOSITORY_FEEDBACK_WAIT_TOOL,
} from "./repository-feedback-wait";
import { tedixMcpAITools } from "./ai-sdk-adapter";
import type { ChatTurnParams } from "./chat-turn-input";
import { computerWorkspaceScope } from "./computer-workspace-scope";
import { delegatedWorkLeaseKey } from "./delegated-work-lease";
import {
	computerToolsForDelegatedTurn,
	type DelegationAuthorityMode,
	restrictDelegatedToolSet,
	supervisedDelegationToolSet,
} from "./delegation-authority";
import { capabilityToolSet } from "./delegation-capabilities";
import {
	preflightDelegationTools,
	assertNativeResearchCheckout,
} from "./delegation-preflight";
import type { DelegationCapabilityPlan } from "@tedix/api-contract/schemas/kernel-delegation";
import type { ActiveTurnBinding } from "./runtime-state";
import { NO_FUNDS_TURN_MESSAGE, noFundsTurnTools } from "./no-funds-turn";
import {
	type OperatorConsentAttestation,
	renderOperatorConsentBlock,
} from "./operator-consent";
import { cacheOrderedSystemPrompt } from "./prompt-cache";
import { facetTurnBudgetClass } from "./inference-guardrails";
import {
	type RepositoryMode,
	MACHINE_AND_AGENT_TOOLS_NOTE,
	MACHINE_COMMAND_TOOLS_NOTE,
	PERSONAL_REQUEST_READ_GUIDANCE,
	eventTriggerReplyNote,
	selectRepositoryToolSurface,
	workspaceToolGuidance,
} from "./runtime-tool-guidance";
import {
	selectTrustedTurnTools,
	type SurfaceTrust,
	untrustedTurnSystemAddendum,
	untrustedTurnToolAllowlist,
} from "./turn-trust";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import { createWebSearchAiTools } from "./web-search-tool";
import { createPoppyAgentAiTools } from "./poppy-agent-tools";
import { withTimeout } from "./with-timeout";
import { createWorkApprovalAiTools as workAiTools } from "./work-approval-tools";
import { delegatedWorkTools } from "./delegated-work-tools";
import { agentRunTools } from "./agent-run-tools";
import { machineTools } from "./machine-tools";
import { AGENT_RUN_SUPERVISION_SESSION_PREFIX } from "@tedix/api-contract/schemas/work-agent-runs";
import { tediRepositoryReadTools } from "./repository-read-tools";
import {
	coreMemoryPromptBlock,
	isMemoryReflectionSession,
	memoryReflectionToolSet,
	tediMemoryTools,
} from "./tedi-memory-tools";
import { captureWorkstationTurnContext } from "./workstation-turn-context";
import type { RuntimeFacetTurnsHost } from "./runtime-facet-turns";
import {
	COLD_MCP_SYNC_TIMEOUT_MS,
	SUPERVISED_MCP_SYNC_TIMEOUT_MS,
	CODE_MODE_BATCHING_NOTE,
} from "./facet-turn-context";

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
	 * Workspace tools spread first so an MCP tool that ever collides on a
	 * generic name (`read`, `list`, ...) wins. Cognitive addenda (matched
	 * compiled directives + brain digest + skill guidance) are injected exactly
	 * as on `beforeTurn`/the other facet paths, session-key-gated.
	 */
	async prepareMcpFacetTurn(
		this: RuntimeFacetTurnsHost,
		input: {
			executionRestriction?: ChatTurnParams["executionRestriction"];
			noFunds?: boolean;
			sessionKey: string;
			userMessage: string;
			conversationId: string;
			runId: string;
			traceId?: string;
			workItemId?: string;
			/** Trusted skill-run id for gateway cost attribution only. */
			gatewayAttributionRunId?: string;
			homeRunId?: string;
			/** Set only when a person picked this tedi in the chat. */
			personChatConversationId?: string;
			homeConversationId?: string;
			/** The member the API dispatched this turn for, when it named one. */
			actingUserId?: string;
			/** Set by the API when this turn is a work order Home wrote. */
			homeWorkOrder?: boolean;
			/** Tasks a picked tedi's message names; context beside the message. */
			taskReference?: string;
			/** Set for a turn the scheduler or the runtime started, not a person. */
			trustedInstructionOrigin?: ChatTurnParams["trustedInstructionOrigin"];
			personalRequest?: boolean;
			executionSurface?: ExecutionSurface;
			repositoryMode?: RepositoryMode;
			authorityEnvelope?: DelegationAuthorityEnvelope;
			capabilityPlan?: DelegationCapabilityPlan;
			authorityMode?: DelegationAuthorityMode;
			operatorConsent?: OperatorConsentAttestation;
			/** Omitted ⇒ trusted; `untrusted` keeps the MCP read-only allowlist. */
			trust?: SurfaceTrust;
			/** Restore closures without invoking cognitive retrieval or inference. */
			toolsOnly?: boolean;
		},
	): Promise<{
		tools: ToolSet;
		system: string;
		stableSystemPrefix?: string;
		turnBinding: ActiveTurnBinding | null;
	}> {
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
		const cronTool = this.cronAiTool(input.sessionKey);
		// Connections carry the calling run's personal-read lookup and trace.
		// Isolate them per turn so a scheduled or concurrent turn cannot borrow
		// another request's binding or its supervised credentials. The runtime
		// module stays lazily loaded; starting its fetch beside the platform
		// client keeps a cold import out of the sync's critical path.
		const runtimeModule = import("./mcp-client-runtime");
		runtimeModule.catch(() => undefined);
		const isolatedRequest = supervised || input.personalRequest === true;
		const tediId = this.state.tediId;
		const mcpRuntime = !isolatedRequest
			? await this.getMcpRuntime()
			: tediId
				? new (await runtimeModule).AgentMcpRuntime(
						this.env,
						tediId,
						this.state.orgId,
						(event) => this.publishRuntimeObservation(event),
						(conversationId) =>
							this.computerWorkspace({
								kind: "conversation",
								key: conversationId,
							}).workspace,
						supervised
							? {
									runId: input.runId,
									homeRunId: input.homeRunId!,
									workItemId: input.workItemId!,
								}
							: undefined,
					)
				: null;
		let mcpSyncMs = 0;
		const preflightRequired = Boolean(
			supervised && input.capabilityPlan && !input.executionRestriction,
		);
		let syncFailure: { error: unknown; reported: boolean } | undefined;
		if (isolatedRequest && mcpRuntime) {
			const syncStartedAt = Date.now();
			const sync = mcpRuntime.ensureSynced();
			if (supervised) {
				// The cold-start guard can expire during a healthy server-list read.
				// Wait for the child's own connections before assembling its tools.
				try {
					await withTimeout(
						sync,
						SUPERVISED_MCP_SYNC_TIMEOUT_MS,
						"supervised MCP sync",
					);
				} catch (error) {
					if (preflightRequired) syncFailure = { error, reported: false };
					console.warn(
						"[isolate-mcp] supervised MCP sync unavailable; no parent credential fallback",
						{ exception: exceptionTopology(error) },
					);
				}
			} else {
				sync.catch((error) =>
					console.warn("[isolate-mcp] personal-request MCP sync failed", {
						exception: exceptionTopology(error),
					}),
				);
				try {
					await withTimeout(
						sync,
						COLD_MCP_SYNC_TIMEOUT_MS,
						"personal-request MCP sync",
					);
				} catch {
					// A pending sync can be joined on first tool access.
				}
			}
			mcpSyncMs = Date.now() - syncStartedAt;
		}
		const platform = await platformPromise;
		const turnBinding: ActiveTurnBinding | null =
			mcpRuntime && platform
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
						scheduledMaintenance,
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
			? await preflightDelegationTools(input.capabilityPlan, async (code) => {
					if (!mcpRuntime)
						throw new Error(
							"Delegation preflight failed: child MCP credential unavailable",
						);
					if (syncFailure) {
						if (!syncFailure.reported) {
							syncFailure.reported = true;
							throw syncFailure.error;
						}
						const syncStartedAt = Date.now();
						await withTimeout(
							mcpRuntime.ensureSynced({ force: true }),
							SUPERVISED_MCP_SYNC_TIMEOUT_MS,
							"supervised MCP sync",
						);
						mcpSyncMs += Date.now() - syncStartedAt;
						syncFailure = undefined;
					}
					return mcpRuntime.executeTool(
						"tedix_mcp_code",
						{ code },
						{
							resultAudience: "machine",
						},
					);
				})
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
		// A delegated child works on the task Home gave it. Only a tedi in its
		// own conversation, or one a person picked in the chat, starts and
		// steers agent runs and reads from the organization's machines.
		const pickedInChat = supervised && Boolean(input.personChatConversationId);
		// A run Home delegated has no person in the chat, but a person asked for
		// the work. It may run commands on the organization's machines and read
		// their status, nothing else there: no workspace, no file tool, no
		// agent-run tools. The API requires the computer owner to approve
		// commands; status reads change nothing and need no approval.
		const delegatedOnly = supervised && !pickedInChat;
		const runTools: ToolSet = delegatedOnly
			? machineTools({
					getPlatform: () => this.getPlatformClient(),
					commandChat: await delegatedCommandChat(input),
					replyConversationId: input.homeConversationId,
					waitUntil: (promise) => this.ctx.waitUntil(promise),
					write: "commands",
				})
			: {
					...agentRunTools({
						getPlatform: () => this.getPlatformClient(),
						sessionKey: input.sessionKey,
						personChatConversationId: pickedInChat
							? input.personChatConversationId
							: undefined,
						conversationId: input.conversationId,
						runId: input.runId,
						allowDesktop:
							!input.trustedInstructionOrigin && input.trust !== "untrusted",
					}),
					...machineTools({
						getPlatform: () => this.getPlatformClient(),
						commandChat: input.personChatConversationId ?? input.sessionKey,
						replyConversationId:
							input.homeConversationId ??
							input.personChatConversationId ??
							input.conversationId,
						waitUntil: (promise) => this.ctx.waitUntil(promise),
						// Changing files and running commands on a machine is for a
						// chat with a person: never a scheduled turn, a turn the
						// runtime started, or a round that checks on agent runs.
						write:
							!input.trustedInstructionOrigin &&
							!input.sessionKey.startsWith(
								AGENT_RUN_SUPERVISION_SESSION_PREFIX,
							),
					}),
				};
		const repositoryTools = tediRepositoryReadTools(
			this.env,
			this.state.tediId,
		);
		const reflectionTurn = isMemoryReflectionSession(input.sessionKey);
		// A tedi keeps its own memory in its own conversation or when a person
		// picked it, never as a delegated child working on someone's task.
		const memoryTools: ToolSet =
			supervised && !pickedInChat
				? {}
				: tediMemoryTools({
						tediId: this.state.tediId,
						getPlatform: () => this.getPlatformClient(),
						...(reflectionTurn ? { origin: "reflection" as const } : {}),
					});
		const unrestrictedTools: ToolSet = {
			// Computer owns the durable filesystem and no-network isolate shell;
			// native Git and checkpoints share that same workspace substrate.
			...this.workspaceAiTools(computerScope, computerTurnContext),
			...(mcpRuntime ? tedixMcpAITools(mcpRuntime, turnBinding) : {}),
			...workAiTools(() => this.getPlatformClient()),
			...runTools,
			...repositoryTools,
			...memoryTools,
			...(supervised &&
			this.state.tediId &&
			this.state.orgId &&
			hasOperatorRecordPlan(input.capabilityPlan)
				? operatorRecordTools({
						env: this.env,
						tediId: this.state.tediId,
						organizationId: this.state.orgId,
						runId: input.runId,
						homeRunId: input.homeRunId!,
						workItemId: input.workItemId!,
						executeMcp: async (name, args) => {
							if (!mcpRuntime)
								throw new Error(
									"No connected calendar or mail reader is available for this delegation",
								);
							return mcpRuntime.executeTool(name, args, {
								binding: turnBinding,
							});
						},
					})
				: {}),
			...(supervised &&
			input.homeRunId &&
			input.workItemId &&
			input.capabilityPlan?.allowedToolIds.some((id) =>
				[
					"close_completed_work_item",
					"read_steward_work",
					"complete_steward_work",
				].includes(id),
			)
				? delegatedWorkTools({
						getPlatform: () => this.getPlatformClient(),
						homeRunId: input.homeRunId,
						runId: input.runId,
						linkedWorkItemId: input.workItemId,
						stewardCloseoutTargets: input.capabilityPlan.stewardCloseoutTargets,
					})
				: {}),
			...this.browserAiTools(computerScope, turnBinding),
			...this.skillReadTool(turnBinding),
			...this.durableCodemodeAiTools(computerScope, turnBinding),
			...cronTool,
			...computerToolsForDelegatedTurn(
				this.workstationAiTool(computerScope, computerTurnContext),
				input.executionSurface,
			),
			...this.objectStoreAiTools(turnBinding),
			...this.r2SqlAiTool(),
			...createWebSearchAiTools({
				ai: this.env.AI,
				organizationWebSearch: this.state.organizationWebSearch,
				toolPolicy: this.state.toolPolicy,
				runId: input.runId,
				getPlatform: () => this.getPlatformClient(),
			}),
			...createPoppyAgentAiTools({
				enabled: this.state.poppyAgentEnabled,
				db: coreQueryDb(this.env),
				masterKey: this.env.SECRETS_MASTER_KEY,
				apiBaseUrl: this.env.API_URL,
				tediId: this.state.tediId,
				slug: this.state.slug,
			}),
		};
		const supervisedTools = {
			...supervisedDelegationToolSet(
				selectRepositoryToolSurface(unrestrictedTools, input.repositoryMode),
				supervised,
				input.authorityMode === "enforce" || Boolean(input.capabilityPlan),
				hasOperatorRecordPlan(input.capabilityPlan),
			),
			// The delegated surface names none of the agent-run or repository read
			// tools; a tedi the person picked keeps them. A delegated run adds only
			// the machine command tools. A capability plan, an enforced authority
			// envelope and turn trust below still narrow them.
			...(pickedInChat
				? { ...runTools, ...repositoryTools, ...memoryTools }
				: delegatedOnly
					? runTools
					: {}),
		};
		const capabilityTools = capabilityToolSet({
			tools: input.capabilityPlan
				? {
						...supervisedTools,
						tedix_mcp_search_tools: unrestrictedTools.tedix_mcp_search_tools!,
					}
				: supervisedTools,
			plan: input.capabilityPlan,
			onEvaluation: async (evaluation) => {
				await this.eventOutbox.publish({
					id: `${input.runId}:capability:${evaluation.toolCallId}`,
					tediId: this.state.tediId!,
					kind: "delegation.authority.evaluated",
					runId: input.runId,
					conversationId: input.conversationId,
					sequence: 0,
					payload: {
						source: "delegation-capabilities",
						mode: "enforce",
						enforced: true,
						...evaluation,
						capabilityPlan: input.capabilityPlan,
						workItemId: input.workItemId,
						homeRunId: input.homeRunId,
					},
					runtime: { backend: "cloudflare-agents" },
					createdAt: new Date().toISOString(),
				});
			},
		});
		const trust = input.trust ?? "trusted";
		const tools = memoryReflectionToolSet(
			input.sessionKey,
			selectTrustedTurnTools({
				trust,
				allowlist: untrustedTurnToolAllowlist("mcp"),
				full: restrictDelegatedToolSet(
					capabilityTools,
					input.authorityEnvelope,
					input.authorityMode,
				),
			}),
		);
		const feedbackWorkId = input.workItemId;
		const feedbackOrgId = this.state.orgId;
		const feedbackTediId = this.state.tediId;
		if (
			supervised &&
			feedbackWorkId &&
			feedbackOrgId &&
			feedbackTediId &&
			tools.open_computer &&
			!input.capabilityPlan &&
			(input.authorityMode !== "enforce" ||
				input.authorityEnvelope?.allowedToolIds.includes(
					REPOSITORY_FEEDBACK_WAIT_TOOL,
				))
		) {
			tools[REPOSITORY_FEEDBACK_WAIT_TOOL] = tool({
				description:
					"Wait once, for at most two minutes, for the reviewer to send inline feedback on this Work Item. Call only when explicitly asked and after preparing the diff on this run's open repository computer. Leave the computer open until this returns. Feedback arrives as a steering message. On timeout, proceed without assuming approval or feedback.",
				inputSchema: z.strictObject({}),
				execute: async () => {
					const environment = await this.computerEnvironment(
						computerScope,
						computerTurnContext,
					).selected();
					const binding = await this.ctx.storage.get<{
						workItemId: string;
						attemptId: string;
					}>(delegatedWorkLeaseKey(input.runId));
					if (
						!environment?.ready ||
						environment.preparation !== "repository" ||
						binding?.workItemId !== feedbackWorkId
					)
						return {
							error:
								"Open this Work Item's repository computer before waiting for feedback.",
						};
					const target = {
						orgId: feedbackOrgId,
						workItemId: feedbackWorkId,
						attemptId: binding.attemptId,
					};
					const db = coreDb(this.env);
					const [
						{ getAuthoritativeWorkItemAttempt },
						{ getWorkstationInspectionAuthority },
					] = await Promise.all([
						import("@tedix/db/queries/work-items/attempt-authority"),
						import("@tedix/db/queries/workstation-lease-bundle"),
					]);
					const [attempt, authority] = await Promise.all([
						getAuthoritativeWorkItemAttempt(db, {
							...target,
							executor: { type: "tedi", id: feedbackTediId },
						}),
						getWorkstationInspectionAuthority(db, {
							...target,
							tediId: feedbackTediId,
						}),
					]);
					if (
						attempt.runId !== input.runId ||
						!authority ||
						authority.workstationLease.id !== environment.leaseId
					)
						return {
							error:
								"This run no longer owns the inspected repository computer.",
						};
					const leaseExpiry = authority.workstationLease.expiresAt;
					return {
						deadlineAt: Math.min(
							Date.now() + REPOSITORY_FEEDBACK_WAIT_MS,
							Date.parse(attempt.expiresAt ?? ""),
							leaseExpiry ? Date.parse(leaseExpiry) : Number.POSITIVE_INFINITY,
							input.authorityEnvelope?.expiresAt
								? Date.parse(input.authorityEnvelope.expiresAt)
								: Number.POSITIVE_INFINITY,
						),
					};
				},
			});
		}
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
			mcpSyncMs,
			preflightMs,
			addendaMs,
			setupMs: Date.now() - setupStartedAt,
		});
		const toolsNote = scheduledMaintenance
			? "Use Tedix Unified Code Mode for scheduled work. Discover the exact callable and schema on demand, including tools for finding skills and reading their instructions."
			: workspaceToolGuidance({
					supervised,
					repositoryMode: input.repositoryMode,
				}) +
				(input.capabilityPlan
					? ` This delegation is restricted to ${input.capabilityPlan.allowedToolIds.join(", ")}. Use tedix_mcp_call_tool with the exact schemas supplied below; arbitrary Code Mode is unavailable. If retrieval fails, report the capability gap rather than inventing a result.\n${wrapUntrustedInput(requiredSchemas.join("\n"), "delegated_tool_schemas")}`
					: "");
		// Per-turn addenda (memory recall, matched directives, retrieved skills)
		// follow the turn-invariant runtime contract so the provider prefix cache
		// can reuse everything before them.
		const stableBlocks = [
			this.state.systemPrompt,
			mcpRuntime?.getSystemInstructions({
				includeGuidance: !supervised && !scheduledMaintenance,
			}) ?? "",
			toolsNote,
			tools.run_machine_command && tools.start_agent_run
				? MACHINE_AND_AGENT_TOOLS_NOTE
				: tools.run_machine_command
					? MACHINE_COMMAND_TOOLS_NOTE
					: "",
			isolatedRequest ? PERSONAL_REQUEST_READ_GUIDANCE : "",
			CODE_MODE_BATCHING_NOTE,
			trust === "untrusted" ? untrustedTurnSystemAddendum("mcp") : "",
		];
		const stableSystemPrefix = scheduledMaintenance
			? cacheOrderedSystemPrompt(stableBlocks, [])
			: undefined;
		let system = cacheOrderedSystemPrompt(stableBlocks, [
			coreMemory,
			addenda,
			input.taskReference ?? "",
			tools.tedix_mcp_code && (input.homeConversationId || !supervised)
				? eventTriggerReplyNote(
						input.homeConversationId ?? input.conversationId,
					)
				: "",
		]);
		// Runtime-authored consent block: appended to the
		// SYSTEM prompt, never the user message, so the one trustworthy consent
		// representation lives on the side of the turn tenant text cannot reach.
		// The log pairs with the gateway's "operator-consent attached" line so
		// attach→render is auditable end to end.
		if (input.operatorConsent) {
			system = `${system}\n\n${renderOperatorConsentBlock(input.operatorConsent)}`;
			console.log(
				`[isolate.do] operator-consent rendered: run=${input.operatorConsent.runId} createdBy=${input.operatorConsent.createdBy} turnRun=${input.runId}`,
			);
		}
		return {
			tools: input.executionRestriction
				? {}
				: noFundsTurnTools(tools, input.noFunds),
			system: input.noFunds ? `${system}\n\n${NO_FUNDS_TURN_MESSAGE}` : system,
			...(stableSystemPrefix ? { stableSystemPrefix } : {}),
			turnBinding,
		};
	},
};

/**
 * Each delegated run has its own session key, so a computer owner's standing
 * approval keyed on it never reached the next run. Runs the same person
 * delegates from the same Home conversation share one command chat instead;
 * without both, the run keeps its own key.
 */
async function delegatedCommandChat(input: {
	sessionKey: string;
	homeConversationId?: string;
	actingUserId?: string;
}) {
	if (!input.homeConversationId || !input.actingUserId) return input.sessionKey;
	const key = await sha256Hex(
		JSON.stringify([input.actingUserId, input.homeConversationId]),
	);
	return `delegated:${key.slice(0, 32)}`;
}
