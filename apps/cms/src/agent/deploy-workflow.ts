import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
	type WorkflowStepConfig,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { coreQueryDb, withCoreStore } from "@tedix/db/core-store/scope";
import { getCmsSiteById } from "@tedix/db/queries/cms-sites";
import {
	listOpenWorkDeployBlockCommits,
	releaseWorkDeployBlocks,
} from "@tedix/db/queries/work-items/run-block";
import {
	buildSurfaceUrl,
	platformDomainForEnvironment,
} from "@tedix/tenant-directory";
import { errorMessage } from "@tedix/worker-kit/error-message";
import { getSiteBuilderSandbox, type CmsSandbox } from "../sandbox";
import type { AppBindings } from "../types";
import {
	CMS_BUILD_OBSERVATION_GRACE_MS,
	CMS_BUILD_CONTROL_RPC_TIMEOUT_MS,
	CMS_BUILD_TIMEOUT_MS,
} from "./build-runner";
import {
	CmsUnknownProcessOutcomeError,
	withExactCmsSiteRestorePermit,
} from "./cms-restore-permit";
import type { CmsDeployWorkflowParams } from "./deploy-admission";
import { removeDeployAttemptWorkspace } from "./deploy-attempt-workspace";
import {
	buildDeployAttempt,
	CMS_BUILD_PREPARATION_BUDGET_MS,
	createSourceWorkspace,
	resolveTemplateSlug,
} from "./deploy-build";
import { CmsDeployFailure, type DeployRollback } from "./deploy-failure";
import { checkDeployHealth } from "./deploy-health-check";
import { publishStagedCmsBundle } from "./deploy-publish";
import { stageDeploySnapshot } from "./deploy-snapshot-io";
import { cleanupStagedBundle } from "./deploy-staging";
import { type DeployPhaseState, recordDeployPhase } from "./deploy-status";
import { digestEditableThemeSource } from "./source-provenance";
import { themeArtifactRepoName } from "./theme-artifact-repo";
import { readThemeCandidate, stageThemeCandidate } from "./theme-candidate";

const BUILD_WORKFLOW_SAFETY_MARGIN_MS = 90_000;
const BUILD_WORKFLOW_TIMEOUT_MINUTES = Math.ceil(
	(CMS_BUILD_PREPARATION_BUDGET_MS +
		CMS_BUILD_TIMEOUT_MS +
		CMS_BUILD_OBSERVATION_GRACE_MS +
		3 * CMS_BUILD_CONTROL_RPC_TIMEOUT_MS +
		BUILD_WORKFLOW_SAFETY_MARGIN_MS) /
		60_000,
);
export const CMS_SNAPSHOT_STAGING_BUDGET_MS = 8 * 60 * 1000;
const SNAPSHOT_WORKFLOW_SAFETY_MARGIN_MS = 60_000;
const SNAPSHOT_WORKFLOW_TIMEOUT_MINUTES = Math.ceil(
	(BUILD_WORKFLOW_TIMEOUT_MINUTES * 60_000 +
		CMS_SNAPSHOT_STAGING_BUDGET_MS +
		SNAPSHOT_WORKFLOW_SAFETY_MARGIN_MS) /
		60_000,
);

export type DeployWorkflowParams = CmsDeployWorkflowParams;

function cmsUrlFor(orgSlug: string, env: string): string {
	const url = buildSurfaceUrl("cms", orgSlug, {
		platformDomain: platformDomainForEnvironment(env || "production"),
	});
	if (!url) throw new Error("CMS organization slug is required");
	return url;
}

/**
 * DeployWorkflow — durable, retryable theme deploy via Cloudflare Workflows.
 *
 * Replaces the synchronous deploy() flow that exceeded the 60s upstream MCP
 * timeout. Each step is small, idempotent, and individually retryable.
 *
 * Flow:
 *   preflight → build-theme → snapshot-theme → cleanup-build-workspace →
 *   publish-bundle → health-check → cleanup-staging
 *
 * The bundle (~500KB-1MB) is staged in R2 between steps rather than serialized
 * through workflow state, since step-return state has size limits and the
 * bundle does not need to live in the engine's storage.
 */
export class DeployWorkflow extends WorkflowEntrypoint<
	AppBindings,
	DeployWorkflowParams
> {
	async run(
		event: WorkflowEvent<DeployWorkflowParams>,
		step: WorkflowStep,
	): Promise<{
		version: number;
		etag: string;
		url: string;
		candidateId?: string;
	}> {
		return withCoreStore(
			this.env,
			() => this.runInner(event, step),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	private async runInner(
		event: WorkflowEvent<DeployWorkflowParams>,
		step: WorkflowStep,
	): Promise<{
		version: number;
		etag: string;
		url: string;
		candidateId?: string;
	}> {
		const {
			siteId,
			restoreEpoch,
			orgSlug,
			summary,
			sourceCommit,
			nextBundleVersion: admittedNextBundleVersion,
			expectedActiveVersion: admittedExpectedActiveVersion,
			stageOnly,
			candidateId,
		} = event.payload;
		const jobId = event.instanceId;
		const env = this.env;
		// A pinned theme commit builds in its own server-bound container; a deploy
		// without one builds the authoring disk.
		const getExecutionSandbox = () =>
			getSiteBuilderSandbox(
				env,
				orgSlug,
				sourceCommit ? { kind: "deploy", jobId } : undefined,
			);
		// Workflow.restart() retains its original payload; a job must stay bound to
		// the site it was admitted for, even if a later site reuses the slug.
		if (!siteId || !Number.isSafeInteger(restoreEpoch) || restoreEpoch < 0) {
			throw new NonRetryableError(
				"CMS deploy workflow has no pinned site ID and restore epoch",
			);
		}
		const withSitePermit = <T>(
			operation: () => Promise<T>,
			options?: { retainPermitOnUnknownProcessOutcome: true },
		) =>
			withExactCmsSiteRestorePermit(
				env.DB,
				{ siteId, slug: orgSlug, restoreEpoch },
				operation,
				options,
			);
		let failureDetails: Record<string, unknown> | undefined;
		let currentPhase = "preflight";
		const guardedStep = <T extends Rpc.Serializable<T>>(
			name: string,
			config: WorkflowStepConfig,
			operation: () => Promise<T>,
			permitOptions?: { retainPermitOnUnknownProcessOutcome: true },
		) => {
			currentPhase = name;
			return step.do(name, config, () =>
				withCoreStore(env, async () => {
					failureDetails = undefined;
					try {
						return await withSitePermit(operation, permitOptions);
					} catch (error) {
						failureDetails ??= {
							phase: name,
							...(error instanceof CmsDeployFailure ? error.block : undefined),
							code:
								error instanceof CmsDeployFailure
									? error.code
									: "DEPLOY_STEP_FAILED",
							retryable:
								error instanceof CmsDeployFailure
									? error.retryable
									: !(
											error instanceof NonRetryableError ||
											error instanceof CmsUnknownProcessOutcomeError
										),
							rollback: "not_required",
							correlationId: jobId,
						};
						console.error("cms.deploy.failed", {
							jobId,
							...failureDetails,
							error,
							errorMessage: errorMessage(error),
						});
						await record(
							name,
							"failed",
							"Deploy step failed",
							failureDetails,
						).catch(() => undefined);
						// The permit helper must see the original type so it can retain
						// the fence. The Workflow engine must then stop retrying this
						// step, because the native process may still be running.
						if (error instanceof CmsDeployFailure && !error.retryable)
							throw new NonRetryableError(error.message);
						if (error instanceof CmsUnknownProcessOutcomeError) {
							throw new NonRetryableError(error.message);
						}
						throw error;
					}
				}),
			);
		};
		const record = (
			phase: string,
			status: DeployPhaseState,
			message?: string,
			details?: Record<string, unknown>,
		) => {
			if (status === "failed" && phase === "health-check") {
				const rollback: DeployRollback = details?.rollbackError
					? "failed"
					: details?.rollbackConflict
						? "conflict"
						: details?.rolledBackTo
							? "succeeded"
							: "not_available";
				failureDetails = { ...failureDetails, rollback };
			}
			return withSitePermit(() =>
				recordDeployPhase(env.SITE_BUILDER_STORAGE, {
					jobId,
					orgSlug,
					phase,
					status,
					message,
					details:
						status === "failed" ? { ...details, ...failureDetails } : details,
				}),
			);
		};

		const cleanupStaging = async (stagingAttemptId: string) => {
			// Cleanup cannot invalidate a staged candidate or a healthy publication.
			// Catch outside the step so permit and Workflow errors are nonfatal too.
			try {
				await step.do(
					"cleanup-staging",
					{ retries: { limit: 1, delay: "5 seconds" }, timeout: "1 minute" },
					() =>
						withCoreStore(env, () =>
							withSitePermit(async () => ({
								deleted: await cleanupStagedBundle(
									env.SITE_BUILDER_STORAGE,
									orgSlug,
									stagingAttemptId,
								),
							})),
						),
				);
			} catch (error) {
				console.warn(
					`[deploy-workflow] staging cleanup deferred for ${orgSlug}/${jobId}:`,
					error,
				);
			}
		};

		await record("queued", "queued", "Deploy workflow queued", {
			summary,
			sourceCommit,
		});

		// A named source commit is the deploy's source of truth: every attempt
		// that builds re-materializes it, so a container reset between or
		// during steps restores the tenant theme instead of the stock starter.
		const sourceRevision = sourceCommit
			? { kind: "artifacts_commit" as const, value: sourceCommit }
			: null;

		try {
			const candidate = candidateId
				? await guardedStep(
						"load-candidate",
						{ retries: { limit: 0, delay: "1 second" }, timeout: "1 minute" },
						async () => {
							const stored = await readThemeCandidate(
								env.BUNDLES_BUCKET,
								orgSlug,
								candidateId,
							);
							if (
								stored.siteId !== siteId ||
								stored.restoreEpoch !== restoreEpoch
							)
								throw new NonRetryableError("Candidate site identity changed");
							return stored;
						},
					)
				: null;
			// The candidate identifies preview inputs; publication owns a new generation.
			const nextBundleVersion = admittedNextBundleVersion;
			const expectedActiveVersion = candidate
				? candidate.expectedActiveVersion
				: admittedExpectedActiveVersion;
			let snapshot: {
				stagingAttemptId: string;
				fileCount: number;
				staticCount: number;
			};
			if (candidate) {
				snapshot = {
					stagingAttemptId: candidate.stagingAttemptId,
					fileCount: 0,
					staticCount: 0,
				};
			} else {
				// Resolve the tenant's Site Builder starter slug. Absent/"tedix" => the
				// historical default path (no template overlay; locked resync uses the
				// tedix snapshot). Unknown slugs fail before a workspace is changed.
				const templateSlug = await resolveTemplateSlug(env.DB, orgSlug);
				const prepareWorkspace = (sandbox: CmsSandbox) =>
					createSourceWorkspace(sandbox, {
						env,
						jobId,
						orgSlug,
						sourceCommit,
						templateSlug,
					});

				// ------------------------------------------------------------------
				// Step 0 — preflight (pin editable source in a private workspace)
				// A source-backed deploy copies the immutable starter and materializes
				// the named Artifacts commit there. A sandbox-only deploy copies the
				// current authoring workspace. Both resync locked platform files in the
				// private copy and return one durable editable-source digest.
				// ------------------------------------------------------------------
				await record("preflight", "running", "Preparing workspace", {
					templateSlug,
				});
				const pinnedSource = await guardedStep(
					"preflight",
					{
						retries: { limit: 1, delay: "5 seconds" },
						timeout: "2 minutes",
					},
					async () => {
						const sandbox = getExecutionSandbox();
						const prepared = await prepareWorkspace(sandbox);
						try {
							const editableSource = await digestEditableThemeSource(
								sandbox,
								templateSlug,
								prepared.path,
							);
							await record(
								"preflight",
								"complete",
								"Editable theme source identified",
								{
									copied: prepared.resync.copied.length,
									skipped: prepared.resync.skipped.length,
									sourceRevision: sourceRevision ?? {
										kind: "editable_source_digest",
										value: editableSource.digest,
									},
									sourceFileCount: editableSource.fileCount,
								},
							);
							return editableSource;
						} finally {
							await removeDeployAttemptWorkspace(sandbox, prepared.path);
						}
					},
					{ retainPermitOnUnknownProcessOutcome: true },
				);
				// ------------------------------------------------------------------
				// Step 1 — build in a private workspace. Snapshotting hundreds of
				// modules used to share this step with Astro and made retries rebuild
				// the theme. The build step keeps its workspace until the snapshot is
				// durable, so a snapshot retry can reuse completed output.
				// ------------------------------------------------------------------
				await record("build-and-snapshot", "running", "Building Astro bundle");
				const buildAttempt = () =>
					buildDeployAttempt({
						env,
						jobId,
						orgSlug,
						templateSlug,
						pinnedSource,
						getExecutionSandbox,
						prepareWorkspace,
						record,
					});
				const built = await guardedStep(
					"build-theme",
					{
						retries: { limit: 2, delay: "10 seconds" },
						timeout: `${BUILD_WORKFLOW_TIMEOUT_MINUTES} minutes`,
					},
					buildAttempt,
					{ retainPermitOnUnknownProcessOutcome: true },
				);

				// Step 2 — stage the completed build in R2. Every retry gets a
				// distinct staging prefix: a callback abandoned by Workflows can keep
				// writing without corrupting the winning attempt's manifest.
				const builtSnapshot = await guardedStep(
					"snapshot-theme",
					{
						retries: { limit: 2, delay: "10 seconds" },
						timeout: `${SNAPSHOT_WORKFLOW_TIMEOUT_MINUTES} minutes`,
					},
					() =>
						stageDeploySnapshot({
							sandbox: getExecutionSandbox(),
							bucket: env.SITE_BUILDER_STORAGE,
							orgSlug,
							built,
							buildAttempt,
							sourceRevision,
							record,
						}),
					{ retainPermitOnUnknownProcessOutcome: true },
				);
				await guardedStep(
					"cleanup-build-workspace",
					{
						retries: { limit: 1, delay: "5 seconds" },
						timeout: "1 minute",
					},
					async () => {
						try {
							const sandbox = getExecutionSandbox();
							const paths = new Set([built.workspace, builtSnapshot.workspace]);
							const outcomes = await Promise.allSettled(
								[...paths].map((path) =>
									removeDeployAttemptWorkspace(sandbox, path),
								),
							);
							const unknownOutcome = outcomes.find(
								(outcome): outcome is PromiseRejectedResult =>
									outcome.status === "rejected" &&
									outcome.reason instanceof CmsUnknownProcessOutcomeError,
							);
							if (unknownOutcome) throw unknownOutcome.reason;
							const cleaned = outcomes.every(
								(outcome) => outcome.status === "fulfilled",
							);
							if (!cleaned) {
								console.warn(
									`[deploy-workflow] attempt workspace cleanup deferred for ${orgSlug}/${jobId}`,
								);
							}
							return { cleaned };
						} catch (error) {
							if (error instanceof CmsUnknownProcessOutcomeError) throw error;
							console.warn(
								`[deploy-workflow] attempt workspace cleanup deferred for ${orgSlug}/${jobId}:`,
								error,
							);
							return { cleaned: false };
						}
					},
					{ retainPermitOnUnknownProcessOutcome: true },
				);

				snapshot = builtSnapshot;
			}

			if (stageOnly) {
				const staged = await guardedStep(
					"stage-candidate",
					{ retries: { limit: 2, delay: "10 seconds" }, timeout: "10 minutes" },
					() =>
						stageThemeCandidate(
							env,
							event.payload,
							jobId,
							snapshot.stagingAttemptId,
						),
				);
				await record(
					"staged",
					"complete",
					"Theme candidate staged without activation",
				);
				await cleanupStaging(snapshot.stagingAttemptId);
				return {
					version: staged.version,
					etag: staged.etag,
					url: "",
					candidateId: staged.id,
				};
			}

			// ------------------------------------------------------------------
			// Step 3 — publish bundle to R2 + register tenant_bundles row
			// Reads the staged multi-file bundle out of SITE_BUILDER_STORAGE and hands
			// it to the provisioning package, which PUTs every file under
			// tedix-cms-bundles/{slug}/v{N}/, reserves a tenant_bundles row,
			// and activates it only when the expected predecessor is still active.
			// The version and expected active predecessor are captured at admission.
			// Step replay therefore targets the same generation and the activation
			// CAS cannot displace a newer successful deploy.
			// ------------------------------------------------------------------
			await record("publish-bundle", "running", "Publishing staged bundle");
			const published = await guardedStep(
				"publish-bundle",
				{
					retries: { limit: 2, delay: "10 seconds" },
					timeout: "10 minutes",
				},
				async () => {
					if (candidate && Date.parse(candidate.expiresAt) <= Date.now())
						throw new NonRetryableError("Theme candidate expired");
					return publishStagedCmsBundle({
						env,
						stagingBucket: candidate ? env.BUNDLES_BUCKET : undefined,
						expectedCandidateEtag: candidate?.etag,
						site: { siteId, slug: orgSlug, restoreEpoch },
						orgSlug,
						stagingAttemptId: snapshot.stagingAttemptId,
						summary,
						jobId,
						nextBundleVersion,
						expectedActiveVersion,
						record,
					});
				},
			);

			const url = cmsUrlFor(orgSlug, env.ENVIRONMENT || "production");

			// ------------------------------------------------------------------
			// Step 4 — health check + auto-rollback
			// Probes real HTML, its declared CSS/JS, and an image transform.
			// Runtime attestations bind uncached responses to this candidate.
			// An unhealthy existing-site upgrade is rolled back immediately:
			// flip is_active back to the previous version so the live site recovers
			// without human intervention.
			// First publication also initializes native schemas over tenant DB RPC.
			// Allow its measured cold-start tail without changing upgrade policy.
			// ------------------------------------------------------------------
			const firstPublication = expectedActiveVersion === null;
			await record("health-check", "running", "Checking live bundle", { url });
			const health = await guardedStep(
				"health-check",
				firstPublication
					? {
							retries: { limit: 1, delay: "10 seconds" },
							timeout: "120 seconds",
						}
					: { retries: { limit: 0, delay: "1 second" }, timeout: "60 seconds" },
				() =>
					checkDeployHealth({
						env,
						site: { siteId, slug: orgSlug, restoreEpoch },
						jobId,
						url,
						published,
						expectedActiveVersion,
						firstPublication,
						record,
						setFailureDetails: (details) => {
							failureDetails = details;
						},
					}),
			);
			if (!health.ok) {
				throw new Error(
					health.rollbackConflict
						? `Health check failed (HTTP ${health.status}) — rollback skipped because bundle activation changed. Probe: ${health.probeUrl}`
						: health.rolledBackTo
							? `Health check failed (HTTP ${health.status}) — rolled back to v${health.rolledBackTo}. Probe: ${health.probeUrl}`
							: `Health check failed (HTTP ${health.status}) — no prior version to rollback to. Probe: ${health.probeUrl}`,
				);
			}

			const revision = published.sourceRevision;
			if (revision?.kind === "artifacts_commit") {
				await guardedStep(
					"record-live-theme",
					{ retries: { limit: 3, delay: "10 seconds" }, timeout: "5 minutes" },
					async () => {
						const db = coreQueryDb(env);
						const site = await getCmsSiteById(db, siteId);
						if (!site || site.slug !== orgSlug)
							throw new Error("Published CMS site unavailable");
						const orgId = site.organizationId;
						const surface = `${orgSlug} cms theme`;
						const waiting = new Set(
							await listOpenWorkDeployBlockCommits(db, orgId, surface),
						);
						if (!waiting.size) return;
						const liveCommits = [revision.value];
						waiting.delete(revision.value);
						if (waiting.size && env.ARTIFACTS) {
							const repo = await env.ARTIFACTS.get(
								themeArtifactRepoName(orgSlug),
							);
							for (let offset = 0; waiting.size; offset += 100) {
								const commits = await repo.log({
									ref: revision.value,
									limit: 100,
									offset,
								});
								for (const { hash } of commits)
									if (waiting.delete(hash)) liveCommits.push(hash);
								if (commits.length < 100) break;
							}
						}
						await releaseWorkDeployBlocks(db, {
							orgId,
							surface,
							liveCommits,
							now: new Date().toISOString(),
						});
					},
				);
			}

			// Cleanup is deliberately separate from publish-bundle. A retried publish
			// must always see the same immutable staged inputs, even when a prior
			// attempt completed its R2/D1 writes but failed before its result was
			// durably committed by the Workflow engine. Remove only the winning
			// attempt's prefix. An abandoned attempt may still be writing its own
			// prefix after an internal Workflow error; those bounded retry leftovers
			// remain under themes/<org>/staging/<jobId>-a<uuid> for later age-based
			// recovery cleanup after the whole Workflow is terminal.
			if (!candidate) await cleanupStaging(snapshot.stagingAttemptId);

			await record("complete", "complete", "Deploy completed", {
				version: published.version,
				url,
				fileCount: snapshot.fileCount,
				staticCount: snapshot.staticCount,
			});
			return { version: published.version, etag: published.etag, url };
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			// A deprovision reservation can close the site between stages. Its
			// denied permit also denies the failure receipt; preserve the original
			// failure without writing an unguarded status under a reused slug.
			failureDetails ??= {
				phase: currentPhase,
				code: "DEPLOY_STEP_FAILED",
				retryable: !(err instanceof NonRetryableError),
				rollback: "not_required",
				correlationId: jobId,
			};
			console.error("cms.deploy.failed", {
				jobId,
				...failureDetails,
				error: err,
				errorMessage: message,
			});
			await record("failed", "failed", message, failureDetails).catch(
				() => undefined,
			);
			throw err;
		}
	}
}
