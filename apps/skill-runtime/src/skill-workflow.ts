/**
 * Static `WorkflowEntrypoint` registered with Cloudflare Workflows.
 *
 * The Workflows engine invokes this class for every run. We use
 * `@cloudflare/dynamic-workflows` to:
 *
 *  1. Read the dispatcher metadata stashed on `event.payload` by
 *     `wrapWorkflowBinding()` at create time.
 *  2. Re-load the per-tenant Worker via env.LOADER.
 *  3. Forward `run(event, step)` to the loaded Worker's
 *     `TenantSkillWorkflow.run`.
 *
 * The `WORKFLOWS` binding in `cloudflare.config.ts` names this class
 * (`SkillWorkflow`).
 */

import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { skillRuntimeDb } from "./db";
import { coreDb } from "@tedix/db/core-store/scope";
import {
	renewFactoryHealthPurpose,
	resolveFactoryRunContext,
} from "@tedix/db/queries/factories/build-state";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { loadPinnedFactoryContext } from "./factory-context";
import type { WorkflowStep } from "cloudflare:workers";
import { createDynamicWorkflowEntrypoint } from "@cloudflare/dynamic-workflows";
import {
	parseCapabilityManifest,
	readPinnedCapabilityManifest,
} from "@tedix/api-contract/utils/skill-manifest";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	logFactoryEvidenceRetry,
	logFactoryFailure,
	logSkillRuntimeWarning,
} from "./control-log";
import { listWorkflowCallReceiptStorage } from "./db-artifacts";
import { finishWorkflowExecution } from "./workflow-finish";
import { deliverScheduledReport } from "./scheduled-report";
import { bindWatchFinishedNotifier } from "./watch-finished";
import { loadSkillRunSnapshot } from "./db-runs";
import {
	resolveNamespaceSlugs,
	resolveSkillNamespaceSlugs,
	resolveSkillWorkflowMcpGateway,
} from "./db-mcp";
import { skillRunEnvironmentMatches } from "./db-run-rows";
import { enforceGroundingPolicy } from "./evidence-items";
import { fullyRefusedWorkflowStep } from "./workflow-call-outcome";
import {
	EVIDENCE_SCRAPE_NAMESPACE,
	PLATFORM_EVIDENCE_MANIFEST,
} from "./evidence-core";
import {
	COMPATIBILITY_DATE,
	DYNAMIC_WORKFLOWS_VERSION,
	type SkillRuntimeExportFactories,
	TENANT_WORKER_LIMITS,
} from "./runner-context";
import {
	DISPATCH_SHIM,
	DISPATCH_SHIM_VERSION,
	TENANT_COMPATIBILITY_FLAGS,
	loadSkillRuntime,
	WORKFLOW_BRIDGE_COMPATIBILITY_VERSION,
} from "./runner";
import { WORKFLOW_FETCH_GATE_MODULE } from "./runner-fetch-gate";
import { WORKFLOW_CONTEXT_MODULE } from "./runner-workflow-context";
import { withWorkflowEvidenceRetry } from "./workflow-evidence";
import {
	fingerprintWorkflowError,
	fingerprintWorkflowOutput,
	recordWorkflowExecutionEpochStarted,
} from "./workflow-execution-epoch";
import { assertWorkflowExecutionEpochRuntimePin } from "./workflow-runtime-pin";
import {
	buildOutboundProxyConfigVersion,
	buildWorkflowExecutionCompatibility,
	buildWorkflowLoaderConfigHash,
	outboundProxyConfig,
} from "./workflow-runtime-compatibility";

interface SkillWorkflowEnv extends CoreStoreEnv {
	LOADER: WorkerLoader;
	SKILL_ARTIFACTS: R2Bucket;
	VIDEO_BUCKET: R2Bucket;
	MCP_SERVICE: Fetcher;
	API_SERVICE?: Fetcher;
	PLATFORM_SERVICE_TOKEN: string;
	WORKER_VERSION: WorkerVersionMetadata;
	ENVIRONMENT: "development" | "staging" | "production";
	MCP_URL?: string;
	/**
	 * Platform-global Gemini key. Injected into `network: true` skill outbound,
	 * and used host-side as the grounding entailment judge.
	 */
	GEMINI_API_KEY?: string;
	GOOGLE_SERVICE_ACCOUNT_KEY?: string;
	VERTEX_VIDEO_ENDPOINT?: string;
}

interface SkillDispatcherMetadata {
	skillId: string;
	tediId: string;
	orgId: string;
	runId: string;
}

function normalizeWorkflowResult(value: unknown): unknown {
	if (value === undefined) return undefined;
	const serialized = JSON.stringify(value);
	if (serialized === undefined) {
		throw new Error(
			"WORKFLOW_OUTPUT_NOT_SERIALIZABLE: workflow result must be JSON-serializable",
		);
	}
	return JSON.parse(serialized);
}

export const SkillWorkflow = createDynamicWorkflowEntrypoint<SkillWorkflowEnv>(
	async ({ env, metadata, ctx }) => {
		const { withCoreStore } = await import("@tedix/db/core-store/scope");
		bindWatchFinishedNotifier(env, loadSkillRunSnapshot);
		let skillSlug: string | null = null;
		let executionEpoch: number | null = null;
		return withCoreStore(
			env,
			async () => {
				try {
					const meta = metadata as Partial<SkillDispatcherMetadata>;
					if (!meta.skillId || !meta.tediId || !meta.orgId || !meta.runId) {
						throw new Error(
							`SkillWorkflow: dispatcher metadata missing required fields (got ${JSON.stringify(metadata)})`,
						);
					}

					// The factory is invoked on every hibernation/resume cycle
					// (step.waitForEvent, step.sleep). Always read the run-pinned snapshot
					// so in-flight runs cannot drift when the skill row changes.
					const snapshot = await withWorkflowEvidenceRetry(
						"snapshot.read",
						() => loadSkillRunSnapshot(skillRuntimeDb(), meta.runId!),
					);
					if (!snapshot) {
						throw new Error(
							`SkillWorkflow: run ${meta.runId} is missing a pinned workflow snapshot`,
						);
					}
					if (
						meta.skillId !== snapshot.skillId ||
						meta.tediId !== snapshot.tediId ||
						meta.orgId !== snapshot.orgId
					) {
						throw new Error(
							`SkillWorkflow: dispatcher metadata does not match pinned run ${meta.runId}`,
						);
					}
					if (
						!skillRunEnvironmentMatches(
							snapshot.runtimeEnvironment,
							env.ENVIRONMENT,
						)
					) {
						throw new Error(
							`WORKFLOW_ENVIRONMENT_MISMATCH: run ${meta.runId} belongs to ${snapshot.runtimeEnvironment}, not ${env.ENVIRONMENT}`,
						);
					}
					skillSlug = snapshot.skillSlug;
					executionEpoch = snapshot.executionEpoch;
					await withWorkflowEvidenceRetry(
						"epoch.started",
						() =>
							recordWorkflowExecutionEpochStarted({
								db: skillRuntimeDb(),
								runId: meta.runId!,
								executionEpoch: executionEpoch!,
							}),
						{
							onRetry: (error, attempt) =>
								logFactoryEvidenceRetry("started", error, {
									runId: meta.runId,
									executionEpoch: executionEpoch!,
									attempt,
								}),
						},
					);

					const factory = await withWorkflowEvidenceRetry(
						"factory.context",
						() =>
							loadPinnedFactoryContext(
								skillRuntimeDb(),
								meta.runId!,
								async () => {
									const db = coreDb(env);
									const lane = {
										orgId: snapshot.orgId,
										skillId: snapshot.skillId,
									};
									const context = await resolveFactoryRunContext(db, lane);
									if (
										context?.healthWorkItemId &&
										snapshot.createdBy === "schedule" &&
										!(isRecord(snapshot.params) && snapshot.params.probe)
									) {
										await renewFactoryHealthPurpose(db, {
											...lane,
											healthWorkItemId: context.healthWorkItemId,
											now: new Date().toISOString(),
										});
									}
									return context;
								},
							),
					);
					const manifest = readPinnedCapabilityManifest(
						snapshot.capabilityManifest,
					);
					if (!manifest) {
						throw new Error(
							`SkillWorkflow: run ${meta.runId} has an invalid pinned capability manifest`,
						);
					}
					const reparsedManifest = parseCapabilityManifest(snapshot.skillDoc);
					if (JSON.stringify(reparsedManifest) !== JSON.stringify(manifest)) {
						logSkillRuntimeWarning("factory.capability_parser_drift", {
							runId: meta.runId,
							skillId: snapshot.skillId,
						});
					}
					const namespaces = Object.keys(manifest.mcp ?? {});
					const namespaceToSlug = await resolveSkillNamespaceSlugs(
						skillRuntimeDb(),
						{
							orgId: snapshot.orgId,
							skillId: snapshot.skillId,
							namespaces,
							runId: meta.runId,
						},
					);
					// Routing for the PLATFORM's evidence scrape. Resolved separately from
					// the tenant map so grounding works for every skill without the skill
					// declaring — or being able to widen — scrape access.
					const evidenceNamespaceToSlug = await resolveNamespaceSlugs(
						skillRuntimeDb(),
						[EVIDENCE_SCRAPE_NAMESPACE],
					);
					// Resolve the org-owned Code Mode gateway and the tedi's configured
					// namespace from D1. Neither can be inferred from Tedix's own
					// `tedix-unified`/slug conventions. This lookup grants no capability:
					// manifest gates still run before every call.
					const aggregateGateway = await resolveSkillWorkflowMcpGateway(
						skillRuntimeDb(),
						snapshot.orgId,
						snapshot.tediId,
					);
					if (!aggregateGateway) {
						throw new Error(
							`MCP_AGGREGATE_UNRESOLVED: organization ${snapshot.orgId} has no authenticated Code Mode aggregate for tedi ${snapshot.tediId}`,
						);
					}
					const [
						workflowSha256,
						skillDocSha256,
						dispatchShimSha256,
						workflowContextSha256,
						workflowFetchGateSha256,
					] = await Promise.all([
						sha256Hex(snapshot.workflowSource),
						sha256Hex(snapshot.skillDoc),
						sha256Hex(DISPATCH_SHIM),
						sha256Hex(WORKFLOW_CONTEXT_MODULE),
						sha256Hex(WORKFLOW_FETCH_GATE_MODULE),
					]);
					const mcpBaseHost = env.MCP_URL
						? new URL(env.MCP_URL).hostname
						: "mcp.tedix.dev";
					// This hash owns whether an already-started execution epoch can safely
					// resume. Service-token rotation changes the native tedi task key, so it
					// must fail closed before tenant code can repeat a dispatch.
					const { executionCompatibilityHash, serviceTokenVersion } =
						await buildWorkflowExecutionCompatibility({
							serviceToken: env.PLATFORM_SERVICE_TOKEN,
							surface: {
								source: { workflowSha256, skillDocSha256 },
								manifest,
								factory,
								routing: {
									namespaceToSlug,
									aggregateGateway,
									evidenceNamespaceToSlug,
								},
								mcpBaseHost,
								platformEvidenceManifest: PLATFORM_EVIDENCE_MANIFEST,
								runtimeSurface: {
									bridgeCompatibilityVersion:
										WORKFLOW_BRIDGE_COMPATIBILITY_VERSION,
									dispatchShimVersion: DISPATCH_SHIM_VERSION,
									compatibilityDate: COMPATIBILITY_DATE,
									compatibilityFlags: TENANT_COMPATIBILITY_FLAGS,
									dynamicWorkflowsVersion: DYNAMIC_WORKFLOWS_VERSION,
									tenantLimits: TENANT_WORKER_LIMITS,
									modules: {
										dispatchShimSha256,
										workflowContextSha256,
										workflowFetchGateSha256,
									},
								},
							},
						});
					const runtimeProvenance = {
						workerVersionId: env.WORKER_VERSION.id,
						workerVersionTag: env.WORKER_VERSION.tag,
						workerVersionTimestamp: env.WORKER_VERSION.timestamp,
						executionCompatibilityHash,
						dispatchShimVersion: DISPATCH_SHIM_VERSION,
						compatibilityDate: COMPATIBILITY_DATE,
						dynamicWorkflowsVersion: DYNAMIC_WORKFLOWS_VERSION,
						tenantCpuMs: TENANT_WORKER_LIMITS.cpuMs,
						tenantSubRequests: TENANT_WORKER_LIMITS.subRequests,
					};
					// Network-disabled runs have no outbound credential. Network runs
					// version the whole OutboundProxy config, not just one credential.
					const outboundCredentialVersion = manifest.network
						? await buildOutboundProxyConfigVersion(outboundProxyConfig(env))
						: null;
					// Worker Loader ids are cache hints, but a given id must always resolve
					// to identical WorkerCode/config. Deployment and credential versions
					// therefore select a fresh immutable Loader even when the separately
					// computed execution surface remains compatible with an in-flight epoch.
					const secretVersions = {
						serviceToken: serviceTokenVersion,
						outboundCredential: outboundCredentialVersion,
					};
					const loaderConfigHash = await buildWorkflowLoaderConfigHash({
						executionCompatibilityHash,
						deployment: {
							workerVersionId: runtimeProvenance.workerVersionId,
							workerVersionTag: runtimeProvenance.workerVersionTag,
							workerVersionTimestamp: runtimeProvenance.workerVersionTimestamp,
						},
						// One-way versions ensure secret rotation selects a new Loader id.
						// The raw credentials never enter the digest payload or artifacts.
						secretVersions,
					});
					const provenance = {
						source: {
							workflowSha256,
							skillDocSha256,
							skillRevision: snapshot.skillRevision,
							skillSlug: snapshot.skillSlug,
						},
						runtime: { ...runtimeProvenance, loaderConfigHash },
					};
					await withWorkflowEvidenceRetry("epoch.runtime_pin", () =>
						assertWorkflowExecutionEpochRuntimePin({
							db: skillRuntimeDb(),
							runId: meta.runId!,
							pin: {
								executionEpoch: snapshot.executionEpoch,
								provenance,
							},
						}),
					);
					console.log(
						JSON.stringify({
							service: "skill-runtime",
							event: "factory.loaded",
							runId: meta.runId,
							skillId: snapshot.skillId,
							codeBytes: snapshot.workflowSource.length,
							skillDocBytes: snapshot.skillDoc.length,
							mcpNamespaces: namespaces,
							namespaceToSlug,
							network: manifest.network,
							skillRevision: snapshot?.skillRevision ?? null,
							loaderConfigHash,
						}),
					);

					const tenantRunner = loadSkillRuntime(
						env,
						{
							factory,
							skillId: snapshot.skillId,
							skillSlug: snapshot?.skillSlug ?? null,
							tediId: snapshot.tediId,
							aggregateMcpSlug: aggregateGateway.slug,
							tediNamespace: aggregateGateway.tediNamespace,
							orgId: snapshot.orgId,
							runId: meta.runId,
							executionEpoch: snapshot.executionEpoch,
							admittedAt: snapshot.admittedAt,
							createdBy: snapshot.createdBy ?? null,
							workItemId: snapshot.workItemId ?? null,
							loaderConfigHash,
							code: snapshot.workflowSource,
							manifest,
							namespaceToSlug,
							evidenceNamespaceToSlug,
							provenance,
						},
						ctx.exports as unknown as SkillRuntimeExportFactories,
					);
					return {
						async run(event, step) {
							const { withCoreStore } =
								await import("@tedix/db/core-store/scope");
							return withCoreStore(
								env,
								async () => {
									// Workflow callbacks lose run()'s async context across RPC.
									const nativeStep = step as WorkflowStep;
									try {
										// Crossing the Dynamic Worker RPC boundary happens before this
										// point. Normalize once more to the JSON output contract before
										// asserting completion at the static dispatcher boundary.
										const workflowOutput = normalizeWorkflowResult(
											await tenantRunner.run(event, step),
										);
										const refusedStep = await nativeStep.do(
											`tedix epoch ${snapshot.executionEpoch} tool refusal check`,
											() =>
												withCoreStore(env, async () => {
													const receipts: unknown[] = [];
													let after = "";
													for (;;) {
														const rows = await listWorkflowCallReceiptStorage(
															skillRuntimeDb(),
															snapshot.orgId,
															meta.runId!,
															snapshot.executionEpoch,
															after,
														);
														for (const row of rows) {
															const content =
																row.content_inline ??
																(row.content_r2_key
																	? await (
																			await env.SKILL_ARTIFACTS.get(
																				row.content_r2_key,
																			)
																		)?.text()
																	: null);
															if (!content)
																throw new Error(
																	"WORKFLOW_CALL_RECEIPT_UNAVAILABLE",
																);
															receipts.push(JSON.parse(content));
														}
														if (rows.length < 200) break;
														after = rows.at(-1)!.path;
													}
													return fullyRefusedWorkflowStep(receipts);
												}),
										);
										if (refusedStep) {
											const { NonRetryableError } =
												await import("cloudflare:workflows");
											throw new NonRetryableError(
												`WORKFLOW_TOOLS_REFUSED: a tool capability in step ${refusedStep} was wholly refused`,
												"WorkflowToolsRefused",
											);
										}
										// Grounding policy. Evaluated here, in the dispatcher, so a
										// workflow cannot skip its own audit — but recorded as a WARNING,
										// not a failure. A skill authored before this primitive existed
										// declares nothing and is untouched; a skill that declares
										// `grounding.required: true` and never called EVIDENCE.score()
										// leaves a durable verdict at `evidence/policy.json` instead of
										// losing the work it did. Tightening this to a hard failure is a
										// deliberate second step, once skills have had a release to adopt.
										if (manifest.grounding.required) {
											const policyVerdict = await nativeStep.do(
												`tedix epoch ${snapshot.executionEpoch} grounding policy`,
												{
													retries: {
														limit: 3,
														delay: "1 second",
														backoff: "exponential",
													},
													timeout: "30 seconds",
												},
												() =>
													withCoreStore(env, () =>
														enforceGroundingPolicy({
															organizationId: snapshot.orgId,
															db: skillRuntimeDb(),
															artifacts: env.SKILL_ARTIFACTS,
															runId: meta.runId!,
															policy: manifest.grounding,
														}),
													),
											);
											// The enforcement ratchet. `enforce: "fail"` marks the RUN failed
											// when the sealed verdict is a violation — thrown outside the
											// policy step, so the durable verdict at evidence/policy.json is
											// always sealed first, and thrown as NonRetryableError because
											// re-running the dispatcher cannot change an already-scored run.
											// Failing here also fires the skill.failed alerting path (work
											// item to a human). Honest scope: this runs after the tenant
											// workflow returned, so it cannot retract side effects the
											// workflow already performed — withholding a publish on a bad
											// grounding score remains the workflow's own gate (grounding.md).
											if (
												manifest.grounding.enforce === "fail" &&
												policyVerdict.verdict === "warn"
											) {
												// Imported lazily: `cloudflare:workflows` only resolves inside
												// workerd, and this module is also loaded by the plain-Bun test
												// harness, which must never take this branch.
												const { NonRetryableError } =
													await import("cloudflare:workflows");
												throw new NonRetryableError(
													`GROUNDING_POLICY_VIOLATION: ${policyVerdict.code} — ${policyVerdict.message}`,
													"GroundingPolicyViolationError",
												);
											}
										}
										const reportOutputId =
											snapshot.createdBy === "schedule"
												? await nativeStep.do(
														`tedix epoch ${snapshot.executionEpoch} report delivery`,
														{
															retries: { limit: 2, delay: "5 seconds" },
															timeout: "2 minutes",
														},
														() =>
															withCoreStore(env, () =>
																deliverScheduledReport(
																	skillRuntimeDb(),
																	env,
																	{
																		runId: meta.runId!,
																		orgId: snapshot.orgId,
																		tediId: snapshot.tediId,
																		skillId: snapshot.skillId,
																		executionEpoch: snapshot.executionEpoch,
																	},
																	workflowOutput,
																),
															),
													)
												: null;
										let output = workflowOutput;
										if (reportOutputId) {
											// Keep the document body behind the workspace's output access checks.
											const {
												report: _report,
												summary: _summary,
												...details
											} = isRecord(workflowOutput) ? workflowOutput : {};
											output = { ...details, reportOutputId };
										}
										const terminalFingerprint =
											await fingerprintWorkflowOutput(output);
										if (!terminalFingerprint) {
											throw new Error(
												"WORKFLOW_OUTPUT_NOT_FINGERPRINTABLE: workflow result cannot be fenced",
											);
										}
										await nativeStep.do(
											`tedix epoch ${snapshot.executionEpoch} completed fence`,
											{
												retries: {
													limit: 5,
													delay: "1 second",
													backoff: "exponential",
												},
												timeout: "30 seconds",
											},
											() =>
												withCoreStore(env, async () => {
													await finishWorkflowExecution({
														env,
														orgId: meta.orgId!,
														skillSlug,
														result: output,
														db: skillRuntimeDb(),
														runId: meta.runId!,
														executionEpoch: snapshot.executionEpoch,
														outcome: "completed",
														terminalFingerprint,
													});
													return true;
												}),
										);
										return output;
									} catch (error) {
										const message =
											error instanceof Error ? error.message : String(error);
										const terminalFingerprint =
											await fingerprintWorkflowError(message);
										await nativeStep.do(
											`tedix epoch ${snapshot.executionEpoch} failed fence`,
											{
												retries: {
													limit: 5,
													delay: "1 second",
													backoff: "exponential",
												},
												timeout: "30 seconds",
											},
											() =>
												withCoreStore(env, async () => {
													await finishWorkflowExecution({
														env,
														orgId: meta.orgId!,
														skillSlug,
														error,
														db: skillRuntimeDb(),
														runId: meta.runId!,
														executionEpoch: snapshot.executionEpoch,
														outcome: "failed",
														terminalFingerprint,
													});
													return true;
												}),
										);
										throw error;
									}
								},
								(promise) => ctx.waitUntil(promise),
							);
						},
					};
				} catch (err) {
					const meta = metadata as Partial<SkillDispatcherMetadata>;
					const errorMessage = err instanceof Error ? err.message : String(err);
					if (
						meta.runId &&
						executionEpoch != null &&
						!errorMessage.startsWith("WORKFLOW_INSTANCE_RETIRED:")
					) {
						try {
							const terminalFingerprint =
								await fingerprintWorkflowError(errorMessage);
							await withWorkflowEvidenceRetry(
								"epoch.failed",
								() =>
									finishWorkflowExecution({
										env,
										orgId: meta.orgId!,
										skillSlug,
										error: err,
										db: skillRuntimeDb(),
										runId: meta.runId!,
										executionEpoch: executionEpoch!,
										outcome: "failed",
										terminalFingerprint,
									}),
								{
									onRetry: (error, attempt) =>
										logFactoryEvidenceRetry("failed", error, {
											runId: meta.runId,
											executionEpoch: executionEpoch!,
											attempt,
										}),
								},
							);
						} catch (fenceError) {
							throw new Error(
								`WORKFLOW_EPOCH_FAILURE_FENCE_FAILED: ${fenceError instanceof Error ? fenceError.message : String(fenceError)}; original error: ${errorMessage}`,
								{ cause: err },
							);
						}
					}
					logFactoryFailure(err, meta.runId);
					throw err;
				}
			},
			(promise) => ctx.waitUntil(promise),
		);
	},
);
