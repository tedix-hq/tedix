import { TEDI_MEMORY_REFLECTION_SESSION_PREFIX } from "@tedix/api-contract/schemas/tedi-memory";
import { resolveTurnExecutionRestriction } from "./turn-execution-restriction";
import { admitEvaluation } from "./evaluation-context";
import { readWithEvaluationBoundary } from "./evaluation-read-boundary";
import { runtimeWorkflowDiagnosticRunId } from "./runtime-workflow-diagnostic";
import { resolveProvider } from "@cloudflare/codemode";
import { stateTools } from "./workspace-state/workers";
import {
	buildTediConversationId,
	chatSessionKey,
} from "@tedix/api-contract/utils/runtime-identity";
import {
	boundCodeModeLogs,
	shapeBoundedCodeModeResult,
} from "@tedix/tedi-codemode-core/bounded-result";
import { runStatelessCodeMode } from "@tedix/tedi-codemode-core/run-stateless-code";
import type { CodeModeExecutionContext } from "@tedix/tedi-codemode-core/types";
import { DEFAULT_SESSION_KEY } from "@tedix/tedi-session/session-harness";
import * as z from "zod";
import { sanitizeChatAttachments } from "./chat-attachments";
import { CmSessionGate } from "./cm-execution-gate";
import {
	CmExecutionStore,
	type CmExecutionResolve,
	hashCode,
} from "./cm-execution-store";
import {
	computerRepositoryReader,
	computerRepositoryGitReader,
	computerScratchState,
} from "./computer-repository-readers";
import { computerMcpContext } from "./computer-mcp-context";
import { OPERATOR_COMPUTER_SCOPE } from "./computer-workspace-scope";
import {
	createDurableCodeRecovery,
	scopeDurableCodeAction,
} from "./durable-codemode-recovery";
import { recordDirectMcpAuditEvent } from "./mcp-audit";
import {
	actingMemberForRequest,
	skillWorkflowRunId,
} from "./mcp-authorization";
import { callerTrustTierForRequest } from "./mcp-caller-trust";
import { buildDirectTediTaskHandlers } from "./mcp-task-handlers";
import type { RuntimeRequestHost } from "./runtime-request-host";

/**
 * These tools answer anybody who may use the tedi, so a chat only some people
 * can open is not read through them. Those people read it in Tedix.
 */
const isClosedChatSession = (sessionKey: string) =>
	Boolean(chatSessionKey(sessionKey)) ||
	(sessionKey.startsWith(TEDI_MEMORY_REFLECTION_SESSION_PREFIX) &&
		!sessionKey.endsWith(":run"));
const CLOSED_CHAT =
	"Only the people in this chat can read it, in the chat itself.";

export async function serveMcp(
	host: Pick<
		RuntimeRequestHost,
		| "ensureIdentity"
		| "computerWorkspace"
		| "state"
		| "name"
		| "env"
		| "getPlatformClient"
		| "runDurableCode"
		| "searchDurableCode"
		| "describeDurableCode"
		| "getDurableCodeExecution"
		| "listDurableCodeExecutions"
		| "computerCodeRouting"
		| "approveDurableCodeExecution"
		| "rejectDurableCodeExecution"
		| "rollbackDurableCodeExecution"
		| "getDurableCodemodeRuntime"
		| "brainAuditTool"
		| "readConversationForSession"
		| "sessionRepo"
		| "readConversationSummaryForSession"
		| "readMessagesForSession"
		| "runDurableChatTurn"
		| "getMcpRuntime"
		| "meshInject"
		| "cronTool"
		| "repoCommitProposeTool"
		| "computerEnvironment"
		| "repoCommitStatusTool"
		| "repoCommitDrainTool"
		| "listArtifactFilesTool"
		| "readOwnedRuntimeWorkflow"
		| "readArtifactFileTool"
		| "writeArtifactFileTool"
		| "workstationAiTool"
		| "getSqlRunner"
		| "ctx"
		| "drainPendingCodemodeExecutions"
		| "proposeCodemodeExecuteApproval"
	>,
	request: Request,
	hints: ReturnType<RuntimeRequestHost["hintsFromHeaders"]>,
): Promise<Response> {
	await host.ensureIdentity(hints);
	const mcpComputer = await computerMcpContext(
		request,
		OPERATOR_COMPUTER_SCOPE,
	);
	const mcpScopedWorkspace = host.computerWorkspace(mcpComputer.scope);
	const mcpWorkspace = mcpScopedWorkspace.workspace;
	const canManageDurableCode =
		request.headers.get("X-Tedix-Can-Manage-Durable-Code") === "true";
	const { handleMcp } = await import("./mcp-mount");
	return handleMcp(
		request,
		host.state.slug || host.name || "tedi",
		{
			recordMcpAuditEvent: (event) =>
				recordDirectMcpAuditEvent(
					host.env.API_SERVICE,
					host.state.orgId,
					host.state.tediId,
					event,
				),
			taskHandlers: buildDirectTediTaskHandlers({
				getPlatform: () => host.getPlatformClient(),
			}),
			runDurableCode: (input) =>
				host.runDurableCode(input, mcpComputer.scope, null),
			searchDurableCode: ({ query }) =>
				host.searchDurableCode(query, mcpComputer.scope),
			describeDurableCode: ({ target }) =>
				host.describeDurableCode(target, mcpComputer.scope),
			getCodeExecution: ({ execution_id }) =>
				host.getDurableCodeExecution(execution_id),
			listCodeExecutions: async ({ limit }) => ({
				executions: await host.listDurableCodeExecutions(
					limit ?? 20,
					mcpComputer.scope,
				),
			}),
			...(canManageDurableCode
				? {
						approveCodeExecution: scopeDurableCodeAction({
							resolve: (id) => host.computerCodeRouting.resolve(id),
							scope: mcpComputer.scope,
							action: ({ execution_id }) =>
								host.approveDurableCodeExecution(execution_id),
						}),
						rejectCodeExecution: scopeDurableCodeAction({
							resolve: (id) => host.computerCodeRouting.resolve(id),
							scope: mcpComputer.scope,
							action: ({
								execution_id,
								seq,
							}: {
								execution_id: string;
								seq: number;
							}) => host.rejectDurableCodeExecution(execution_id, seq),
						}),
						rollbackCodeExecution: scopeDurableCodeAction({
							resolve: (id) => host.computerCodeRouting.resolve(id),
							scope: mcpComputer.scope,
							action: ({ execution_id }) =>
								host.rollbackDurableCodeExecution(execution_id),
						}),
					}
				: {}),
			...(request.headers.get("X-Tedix-Auth-Can-Recover-Durable-Code") ===
			"true"
				? {
						recoverCodeExecution: createDurableCodeRecovery({
							resolve: (id) => host.computerCodeRouting.resolve(id),
							runtime: (scope) => host.getDurableCodemodeRuntime(scope),
							scope: mcpComputer.scope,
						}),
					}
				: {}),

			brainAudit: async (input) => host.brainAuditTool(input),
			conversationGet: async ({ session_key }) => {
				if (isClosedChatSession(session_key)) throw new Error(CLOSED_CHAT);
				return host.readConversationForSession(session_key);
			},
			conversationsList: async ({ limit }) => {
				const max = Math.max(1, Math.min(limit ?? 50, 200));
				const sessionKeys = [
					...new Set([
						DEFAULT_SESSION_KEY,
						...host.sessionRepo
							.listTurns()
							.map((turn) => turn.sessionKey || DEFAULT_SESSION_KEY),
					]),
				].filter((sessionKey) => !isClosedChatSession(sessionKey));
				const conversations = (
					await Promise.all(
						sessionKeys.map((sessionKey) =>
							host.readConversationSummaryForSession(sessionKey),
						),
					)
				)
					.filter((conversation) => conversation.messageCount > 0)
					.sort(
						(left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0),
					);
				return {
					conversations: conversations.slice(0, max),
				};
			},
			messagesRead: async ({ session_key, limit }) => {
				if (isClosedChatSession(session_key)) throw new Error(CLOSED_CHAT);
				return host.readMessagesForSession(session_key, limit);
			},
			messagesSend: async ({
				session_key,
				text,
				trace_id,
				client_request_id,
				attachments,
				evaluation: requestedEvaluation,
				executionRestriction: requestedRestriction,
			}) => {
				const executionRestriction = resolveTurnExecutionRestriction(
					requestedRestriction,
					{ sessionKey: session_key, evaluation: requestedEvaluation },
				);
				if (requestedEvaluation && attachments?.length)
					throw new Error("Evaluation accepts explicit text only");
				const evaluation = requestedEvaluation
					? await admitEvaluation({
							request,
							evaluation: requestedEvaluation,
							orgId: host.state.orgId,
							tediId: host.state.tediId,
							env: host.env,
						})
					: undefined;
				const gatewayAttributionRunId = skillWorkflowRunId(request);
				const turnInput = {
					evaluation,
					executionRestriction,
					sessionKey: session_key,
					text,
					traceId: trace_id,
					clientRequestId: client_request_id,
					...(gatewayAttributionRunId ? { gatewayAttributionRunId } : {}),
					attachments: sanitizeChatAttachments(attachments),
					callerTrust: callerTrustTierForRequest(request.headers),
					noFunds: request.headers.get("X-Tedix-No-Funds") === "true",
					actingUserId: actingMemberForRequest(request),
				};
				return host.runDurableChatTurn(turnInput);
			},
			readResource: async ({ server, uri }) => {
				const mcpRuntime = await host.getMcpRuntime();
				if (!mcpRuntime) throw new Error("MCP runtime unavailable");
				return mcpRuntime.readResource(server, uri);
			},
			readDirectory: async ({ server, uri, cursor }) => {
				const mcpRuntime = await host.getMcpRuntime();
				if (!mcpRuntime) throw new Error("MCP runtime unavailable");
				return mcpRuntime.readDirectory(server, uri, cursor);
			},
			sendTediMessage: async ({
				target,
				text,
				session_key,
				client_request_id,
			}) => {
				const result = await host.meshInject({
					target,
					sessionKey: session_key || DEFAULT_SESSION_KEY,
					text,
					clientRequestId: client_request_id,
				});
				if (!result.ok) throw new Error(result.error);
				return result;
			},
			cron: async (input) => host.cronTool(input),
			repoCommit: async (input) =>
				host.repoCommitProposeTool(input, {
					turnContext: mcpComputer.turnContext,
					readRepoGit: computerRepositoryGitReader(
						(argv) => mcpScopedWorkspace.git.cli({ argv, cwd: "repo" }),
						host.computerEnvironment(
							mcpComputer.scope,
							mcpComputer.turnContext,
						),
					),
					workspace: {
						readFile: computerRepositoryReader(
							mcpWorkspace,
							host.computerEnvironment(
								mcpComputer.scope,
								mcpComputer.turnContext,
							),
						),
					},
				}),
			repoCommitStatus: async (input) => host.repoCommitStatusTool(input),
			repoCommitDrain: async (input) => host.repoCommitDrainTool(input),
			listArtifactFiles: async (input) => host.listArtifactFilesTool(input),
			readArtifactFile: async (input) => {
				const diagnosticRunId = runtimeWorkflowDiagnosticRunId(input.path);
				if (diagnosticRunId)
					return host.readOwnedRuntimeWorkflow(diagnosticRunId);
				return readWithEvaluationBoundary({
					args: input,
					read: () => host.readArtifactFileTool(input),
					identity: {
						runtimeSource: String(host.env.GIT_SHA || "unknown"),
						environment: String(host.env.ENVIRONMENT || "unknown"),
						tediId: host.state.tediId || "",
						slug: host.state.slug || host.name || "",
					},
				});
			},
			writeArtifactFile: async (input) =>
				host.writeArtifactFileTool(input, mcpComputer.turnContext?.runId),
			computerTools: host.workstationAiTool(
				mcpComputer.scope,
				mcpComputer.turnContext,
			),
		},
		{
			LOADER: host.env.LOADER,
			codeModeExtras: async (outerServer, runtime) => {
				// Scratch state refuses access while a Linux computer is selected.
				runtime.addProvider(
					resolveProvider(
						stateTools(
							computerScratchState(
								mcpWorkspace,
								host.computerEnvironment(
									mcpComputer.scope,
									mcpComputer.turnContext,
								),
							),
						),
					),
				);

				// One-shot network-isolated execution retains the CmSessionGate:
				// session authorization or an exact-code, one-use approval grant.
				outerServer.registerTool(
					"execute",
					{
						description: [
							"Run model-supplied JavaScript in a network-isolated JavaScript sandbox (Cloudflare WorkerLoader).",
							"The sandbox has full access to `state.*` (readFile, writeFile, glob, diff, replaceInFiles, applyEdits, JSON helpers) backed by this tedi's durable DO-SQLite workspace — reads/writes are live, not a copy.",
							"No outbound fetch or network is available in the sandbox; use open_computer and exec for shell, process, or repo work. state.* is available only before opening Linux; use the selected file tools or durable Code Mode after opening it.",
							"Returns `{ executionId, result, logs? }` on success, `{ executionId, error }` on failure, or `{ requires_approval, execution_id, risk_tier, session_id }` when parked (session not pre-authorized).",
							"Runs when either the coding session is explicitly pre-authorized via POST /__internal/cm-session/authorize or a prior parked approval created a one-shot exact-code replay grant.",
						].join("\n"),
						inputSchema: z.object({
							code: z
								.string()
								.max(200_000)
								.describe(
									"JavaScript async arrow function to execute (up to 200,000 characters), e.g. `async () => { const txt = await state.readFile({ path: '/notes.md' }); return txt; }`",
								),
						}),
					},
					async ({ code }) => {
						const newExecutionId = crypto.randomUUID();
						const sessionKey = mcpComputer.scope.key;
						const codeHash = await hashCode(code);

						const execStore = new CmExecutionStore(host.getSqlRunner());
						try {
							execStore.pruneExpired();
						} catch {
							// retention is best-effort; never block execution
						}
						const sessionGate = new CmSessionGate(host.ctx.storage);

						// Self-heal the direct (/mcp callTool) path: drain here so a
						// prior parked execution whose approval card is now approved
						// authorizes THIS session in-context, letting the re-issued
						// call run inline without needing a separate chat turn.
						await host.drainPendingCodemodeExecutions().catch(() => {});

						const replayGrant = await sessionGate.consumeReplayGrant(
							sessionKey,
							codeHash,
						);
						const sessionAuthorized =
							replayGrant === null
								? await sessionGate.isSessionAuthorized(sessionKey)
								: false;
						const authorized = sessionAuthorized || replayGrant !== null;
						const executionId =
							replayGrant?.sourceExecutionId ?? newExecutionId;

						if (!authorized) {
							execStore.park({
								id: newExecutionId,
								sessionId: sessionKey,
								codeHash,
							});
							// Bridge to the kernel approval ledger: create a HIGH-risk
							// card the operator can approve from Tedix OS. On
							// approval the next-turn drain authorizes the session.
							const approvalRequestId =
								await host.proposeCodemodeExecuteApproval({
									approvalRequestId: crypto.randomUUID(),
									executionId: newExecutionId,
									sessionKey,
									codeHash,
									conversationId: buildTediConversationId({
										tediRef: host.state.slug || host.state.tediId || "tedi",
										sessionKey,
									}),
								});
							if (approvalRequestId) {
								execStore.updateApprovalId(newExecutionId, approvalRequestId);
							}
							console.log(
								JSON.stringify({
									_cm: "execute_parked",
									executionId: newExecutionId,
									sessionKey,
									risk_tier: "HIGH",
									approvalRequestId,
								}),
							);
							return {
								content: [
									{
										type: "text" as const,
										text: JSON.stringify({
											requires_approval: true,
											execution_id: newExecutionId,
											approval_request_id: approvalRequestId,
											risk_tier: "HIGH",
											session_id: sessionKey,
											message:
												"This coding session is not authorized for `execute`. A HIGH-risk approval request was created for the operator. Once approved, re-issue the same `execute` code in this session and it will run once.",
										}),
									},
								],
								structuredContent: {
									requires_approval: true,
									execution_id: newExecutionId,
									approval_request_id: approvalRequestId,
									risk_tier: "HIGH" as const,
									session_id: sessionKey,
								},
							};
						}

						// Explicit session pre-authorization gets a new ledger row.
						// Exact replay resolves the original parked row instead.
						if (!replayGrant) {
							execStore.markAuthorizedPre({
								id: executionId,
								sessionId: sessionKey,
								codeHash,
								resolvedBy: "policy",
							});
						}

						const context: CodeModeExecutionContext = {
							executionId,
							kind: "code",
						};
						console.log(
							JSON.stringify({
								_cm: "execute_start",
								executionId,
								tediId: host.state.tediId || host.state.slug,
								sessionKey,
								codeLength: code.length,
								...(replayGrant
									? { replayedExecutionId: replayGrant.sourceExecutionId }
									: {}),
							}),
						);
						const resolvedBy = replayGrant ? "operator" : "policy";
						// Audit-row failures must not turn code that already ran into an error.
						const recordResolution = (
							resolution: Omit<CmExecutionResolve, "id" | "resolvedBy">,
						) => {
							try {
								execStore.resolve({
									id: executionId,
									resolvedBy,
									...resolution,
								});
							} catch (storeErr) {
								console.log(
									JSON.stringify({
										_cm: "execute_store_failed",
										executionId,
										error: (storeErr instanceof Error
											? storeErr.message
											: String(storeErr)
										).slice(0, 200),
									}),
								);
							}
						};
						const errorResponse = (message: string) => ({
							content: [
								{
									type: "text" as const,
									text: `Execution error: ${message}`,
								},
							],
							isError: true,
							structuredContent: {
								executionId,
								error: message,
							},
						});

						let result: Awaited<ReturnType<typeof runStatelessCodeMode>>;
						try {
							result = await runStatelessCodeMode({
								code,
								executor: runtime.executor,
								providers: runtime.createProviders(context),
							});
						} catch (err) {
							const message = err instanceof Error ? err.message : String(err);
							console.log(
								JSON.stringify({
									_cm: "execute_end",
									executionId,
									success: false,
									error: message.slice(0, 200),
								}),
							);
							recordResolution({ status: "error", error: message });
							return errorResponse(message);
						}
						console.log(
							JSON.stringify({
								_cm: "execute_end",
								executionId,
								success: !result.error,
								error: result.error?.slice(0, 200),
							}),
						);
						if (result.error) {
							recordResolution({ status: "error", error: result.error });
							return errorResponse(result.error);
						}
						recordResolution({
							status: "authorized_ran",
							result: result.result ?? null,
						});
						const output: Record<string, unknown> = {
							executionId,
							result: shapeBoundedCodeModeResult(result.result ?? null),
						};
						if (replayGrant) {
							output.replayedApprovedExecution = true;
						}
						if (result.logs?.length)
							output.logs = boundCodeModeLogs(result.logs);
						return {
							content: [
								{
									type: "text" as const,
									text: JSON.stringify(output, null, 2),
								},
							],
							structuredContent: output,
						};
					},
				);
			},
			codeModeExtraInstructions: [
				"Computer files and exec share the selected environment. Call open_computer for Linux and use read_execution for long commands. The one-shot state.* provider is scratch-only and refuses access while Linux is selected; durable Code Mode uses the selected filesystem and preserves it for execution recovery.",
			],
		},
	);
}
