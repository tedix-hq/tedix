import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { formatWorkGraphStewardSummary } from "./retention-summary";
import type {
	RetentionCleanupContext,
	RetentionStep,
} from "./retention-maintenance";

/** platform_cron_checkpoints row holding the last org the steward visited before its deadline. */
const WORK_GRAPH_STEWARD_CURSOR_ID = "work-graph-steward:after-org";
const WORK_GRAPH_STEWARD_ORG_PAGE_SIZE = 100;

export function workRetentionSteps({
	env,
	event,
	runId,
	db,
	scheduledDate,
}: RetentionCleanupContext): RetentionStep[] {
	return [
		// Close rationale records still pending after 48h to "partial". The
		// tedix-context plugin's auto-close only covers its in-memory state,
		// which every container reset wipes; orphaned D1 records would stay
		// pending forever and skew corpus-audit and contrastive retrieval.
		{
			id: "stale-rationale",
			run: async () => {
				const { closeStalePendingRationaleRecords } =
					await import("@tedix/db/queries/rationale-records/writes");
				const staleRationaleCount = await closeStalePendingRationaleRecords(
					db,
					2,
				);
				if (staleRationaleCount > 0) {
					console.log(
						`[Scheduled] Stale rationale sweep: ${staleRationaleCount} records auto-closed to partial`,
					);
				}
			},
		},
		{
			id: "skill-improvement-copies",
			run: async () => {
				const { sweepAbandonedSkillImprovements } =
					await import("@tedix/db/queries/cognitive/skill-improvement-cleanup");
				const result = await sweepAbandonedSkillImprovements(db, {
					now: scheduledDate,
				});
				return { removedSkillImprovementCopies: result.removedIds.length };
			},
		},
		// Draft-TTL sweep: ordinary drafts with zero recorded usage and
		// unpromoted flow-ephemeral drafts inactive for 14 days auto-archive
		// fleet-wide. Archived, not deleted.
		{
			id: "draft-skill-ttl",
			run: async () => {
				const { sweepExpiredDraftSkills } =
					await import("@tedix/db/queries/skill-draft-sweep");
				const draftSweep = await sweepExpiredDraftSkills(db, { limit: 500 });
				if (draftSweep.archived > 0) {
					const listed = draftSweep.entries
						.slice(0, 20)
						.map((entry) => entry.slug ?? entry.id)
						.join(", ");
					console.log(
						`[Scheduled] Draft-TTL sweep: archived ${draftSweep.archived} expired draft skill(s): ${listed}${draftSweep.entries.length > 20 ? "…" : ""}`,
					);
				}
			},
		},
		// Probation-TTL sweep: probation facts never retrieved within their TTL
		// auto-archive fleet-wide, in bounded batches per organization (up to
		// FACT_TTL_SWEEP_HOMEOSTAT_MAX_BATCHES_PER_ORG). Archived facts also
		// leave active semantic recall projections.
		{
			id: "probation-fact-ttl",
			run: async ({ deadlineMs }) => {
				const {
					sweepExpiredProbationFacts,
					FACT_TTL_SWEEP_HOMEOSTAT_MAX_BATCHES_PER_ORG,
				} = await import("@tedix/db/queries/fact-lifecycle");
				const probationSweep = await sweepExpiredProbationFacts(db, {
					now: scheduledDate,
					maxBatchesPerOrg: FACT_TTL_SWEEP_HOMEOSTAT_MAX_BATCHES_PER_ORG,
				});
				if (probationSweep.archivedIds.length > 0) {
					const { getFactsByIds } =
						await import("@tedix/db/queries/memory-graph/facts");
					const {
						agentMemoryProjectionProfileNames,
						deleteCanonicalMemoryProjection,
					} = await import("../integrations/cloudflare/agent-memory");
					const archivedFacts = (
						await Promise.all(
							Object.keys(probationSweep.perOrg).map((organizationId) =>
								getFactsByIds(
									db,
									{ organizationId },
									probationSweep.archivedIds,
								),
							),
						)
					).flat();
					for (const fact of archivedFacts) {
						if (Date.now() >= deadlineMs) break;
						await deleteCanonicalMemoryProjection(
							env.AGENT_MEMORY,
							agentMemoryProjectionProfileNames({
								orgId: fact.organizationId,
								tediId: fact.tediId,
								memoryScope: fact.memoryScope,
							}),
							fact.id,
							fact.organizationId,
						);
					}
				}
				if (probationSweep.archived > 0) {
					const perOrgSummary = Object.entries(probationSweep.perOrg)
						.map(([orgId, count]) => `${orgId}=${count}`)
						.join(", ");
					console.log(
						`[Scheduled] Probation-TTL sweep: archived ${probationSweep.archived} unretrieved probation fact(s) across ${Object.keys(probationSweep.perOrg).length} org(s): ${perOrgSummary}`,
					);
				} else {
					console.log(
						`[Scheduled] Probation-TTL sweep: no expired probation facts`,
					);
				}
			},
		},
		// Cron-darkness check: a dark consolidation tier must page, not idle.
		// Flags any expected cognitive cron overdue past 1.5x its interval and
		// mints ONE deduped system work item per dark tedi
		// (sourceIntentId=flywheel-cron-darkness:{tediId}).
		{
			id: "cron-darkness",
			run: async () => {
				const { findDarkCognitiveCrons } =
					await import("@tedix/db/queries/flywheel/cron-darkness");
				const darkCrons = await findDarkCognitiveCrons(db, {
					now: event.scheduledTime,
				});
				if (darkCrons.length > 0) {
					const summary = darkCrons
						.map(
							(cron) =>
								`${cron.tediSlug ?? cron.tediId}/${cron.cronName} last=${cron.lastStartedAt ?? "never"} dark=${cron.hoursSinceLastExecution}h`,
						)
						.join("; ");
					console.error(
						`[Scheduled] DARK COGNITIVE CRONS (${darkCrons.length}): ${summary}`,
					);
					const { upsertCronDarknessWorkItems } =
						await import("@tedix/db/queries/flywheel/cron-darkness-alerts");
					const { sourceIntentIds } = await upsertCronDarknessWorkItems(
						db,
						darkCrons,
						scheduledDate.toISOString(),
					);
					console.error(
						`[Scheduled] Cron-darkness alert work items upserted: ${sourceIntentIds.join(", ")}`,
					);
				} else {
					console.log(
						`[Scheduled] Cron-darkness check: all cognitive crons stamped within grace`,
					);
				}
			},
		},
		// Work-graph steward: daily deterministic coherence sweep per org (link
		// near-duplicate clusters, leave `steward_flag` comments on naming
		// defects or expired attempts). Never cancels a duplicate or rewrites a
		// title; those stay human calls. Organizations are visited in org-id
		// order, one page at a time. At the step deadline the last visited id is
		// kept in a checkpoint, so the next run resumes after it and wraps
		// around instead of starving the same tail.
		{
			id: "work-graph-steward",
			run: async ({ deadlineMs }) => {
				const { listOrgIdsWithOpenWorkItems, runWorkGraphSteward } =
					await import("@tedix/db/queries/work-graph-steward");
				const { getPlatformCronCheckpoint, putPlatformCronCheckpoint } =
					await import("@tedix/db/queries/platform-cron-executions/checkpoints");
				const { recordOverdueWorkReviews } =
					await import("@tedix/db/queries/work-items/hand-in");
				const { settleLapsedChecks } =
					await import("@tedix/db/queries/work-items/lapsed-check-settlement");
				const { triageHeldWorkQuestions } =
					await import("../rpc/routers/agent-turn-attention");
				const stewardNow = scheduledDate.toISOString();
				let resumeAfter: string | null = null;
				try {
					resumeAfter =
						(await getPlatformCronCheckpoint(
							db,
							WORK_GRAPH_STEWARD_CURSOR_ID,
						)) || null;
				} catch (cursorReadError) {
					console.warn("[Scheduled] Work-graph steward cursor read failed", {
						exception: safeExceptionTopology(cursorReadError),
					});
				}
				const saveCursor = async (cursor: string) => {
					try {
						await putPlatformCronCheckpoint(
							db,
							WORK_GRAPH_STEWARD_CURSOR_ID,
							cursor,
						);
					} catch (cursorWriteError) {
						console.warn("[Scheduled] Work-graph steward cursor write failed", {
							exception: safeExceptionTopology(cursorWriteError),
						});
					}
				};
				let dupLinks = 0;
				let flags = 0;
				let idleAccepted = 0;
				let expiredAttempts = 0;
				let overdueReviews = 0;
				let attachedRunQuestions = 0;
				let stewardErrorCount = 0;
				let visited = 0;
				let lastOrgId = null as string | null;
				let deadlineHit = false as boolean;
				const stewardOrg = async (orgId: string) => {
					// Organizations without a runner policy; the hourly sweep
					// settles the rest. Kept apart so a failure here cannot
					// skip the overdue notices and steward below.
					try {
						await settleLapsedChecks(db, orgId, stewardNow);
					} catch (lapsedCheckError) {
						stewardErrorCount++;
						console.warn("[Scheduled] Lapsed Check settlement failed", {
							orgId,
							exception: safeExceptionTopology(lapsedCheckError),
						});
					}
					try {
						overdueReviews += await recordOverdueWorkReviews(
							db,
							orgId,
							stewardNow,
						);
						attachedRunQuestions += await triageHeldWorkQuestions(
							{ db, env },
							{ orgId, at: stewardNow, deadlineMs },
						);
						const outcome = await runWorkGraphSteward(db, {
							orgId,
							now: stewardNow,
							apply: true,
							actions: ["link_duplicates", "flag"],
						});
						dupLinks += outcome.actions.linkedDuplicateRelations;
						flags +=
							outcome.actions.flaggedNaming +
							outcome.actions.flaggedExpiredAttempts;
						idleAccepted += outcome.report.counts.idleAccepted;
						expiredAttempts += outcome.report.counts.expiredAttempts;
						if (outcome.errors.length > 0) {
							stewardErrorCount += outcome.errors.length;
							console.warn("[Scheduled] Work-graph steward partial errors", {
								orgId,
								count: outcome.errors.length,
							});
						}
					} catch (orgStewardError) {
						stewardErrorCount++;
						console.warn("[Scheduled] Work-graph steward organization failed", {
							orgId,
							exception: safeExceptionTopology(orgStewardError),
						});
					}
				};
				// Walk org ids in order from `after`, stopping before `before`.
				const sweep = async (after: string | null, before: string | null) => {
					let pageAfter = after;
					for (;;) {
						const page = await listOrgIdsWithOpenWorkItems(db, {
							limit: WORK_GRAPH_STEWARD_ORG_PAGE_SIZE,
							afterOrgId: pageAfter,
						});
						for (const orgId of page) {
							if (before !== null && orgId >= before) return;
							if (Date.now() >= deadlineMs) {
								deadlineHit = true;
								return;
							}
							visited++;
							await stewardOrg(orgId);
							lastOrgId = orgId;
						}
						if (page.length < WORK_GRAPH_STEWARD_ORG_PAGE_SIZE) return;
						pageAfter = page[page.length - 1]!;
						await saveCursor(pageAfter);
					}
				};
				await sweep(resumeAfter, null);
				if (resumeAfter !== null && !deadlineHit)
					await sweep(null, resumeAfter);
				if (!deadlineHit) await saveCursor("");
				else if (lastOrgId !== null) await saveCursor(lastOrgId);
				if (attachedRunQuestions)
					console.log("[Scheduled] Work blocker questions assigned", {
						attachedRunQuestions,
					});
				if (overdueReviews)
					console.log("[Scheduled] Overdue Work reviews", { overdueReviews });
				console.log(
					formatWorkGraphStewardSummary({
						orgs: visited,
						duplicateLinks: dupLinks,
						flags,
						idleAccepted,
						expiredAttempts,
						errors: stewardErrorCount,
					}),
				);
			},
		},
		// Weekly tedi growth snapshots (Sundays only).
		{
			id: "weekly-growth-snapshots",
			run: async ({ deadlineMs }) => {
				if (scheduledDate.getUTCDay() !== 0) return;
				console.log(
					`[Scheduled] Collecting weekly tedi growth snapshots (${runId})`,
				);
				const { collectAllTediGrowthMetrics, createGrowthSnapshot } =
					await import("@tedix/db/queries/growth-snapshots");
				const snapshotData = await collectAllTediGrowthMetrics(
					db,
					scheduledDate.toISOString().slice(0, 10),
				);
				let created = 0;
				for (const data of snapshotData) {
					if (Date.now() >= deadlineMs) break;
					try {
						await createGrowthSnapshot(db, data);
						created++;
					} catch (snapErr) {
						console.warn(
							`[Scheduled] Growth snapshot failed for tedi ${data.tediId}:`,
							safeExceptionTopology(snapErr),
						);
					}
				}
				console.log(
					`[Scheduled] Growth snapshots complete: ${created}/${snapshotData.length} tedis`,
				);
			},
		},
	];
}
