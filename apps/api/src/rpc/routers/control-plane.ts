import { coreQueryDb } from "@tedix/db/core-store/scope";
import { createDbQueryClient } from "@tedix/db/query-client";
import { getEffectiveActiveAppConfig } from "@tedix/db/queries/control-plane/definitions";
import { listTediControlPlaneBindingHistory } from "@tedix/db/queries/control-plane/revisions";
import { listPlatformCronExecutionSummaries } from "@tedix/db/queries/platform-cron-executions/executions";
import { lastCommitmentWakeCheckpoint } from "@tedix/db/queries/work-items/commitment-wake-cursor";
import { readDispatcherActivity } from "@tedix/db/queries/work-items/dispatcher-health";
import { resolveWorkerRevision } from "../../lib/safe-log-metadata";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { requireOrgId } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { assertOwnedTedi } from "./control-plane-access";
import { stageEventLedgerProcedure } from "./control-plane-event-ledgers";
import { authedOs, controlPlaneOs } from "./control-plane-implementer";
import {
	listRuntimeProfilesProcedure,
	getRuntimeProfileProcedure,
	createRuntimeProfileProcedure,
	listRuntimeProfileRevisionsProcedure,
	publishRuntimeProfileRevisionProcedure,
	diffRuntimeProfileRevisionsProcedure,
	rollbackRuntimeProfileRevisionProcedure,
	deleteRuntimeProfileProcedure,
} from "./control-plane-runtime-profiles";
import {
	listPolicyPacksProcedure,
	getPolicyPackProcedure,
	createPolicyPackProcedure,
	activatePolicyPackRevisionProcedure,
	listPolicyPackRevisionsProcedure,
	publishPolicyPackRevisionProcedure,
	diffPolicyPackRevisionsProcedure,
	rollbackPolicyPackRevisionProcedure,
	deletePolicyPackProcedure,
} from "./control-plane-policy-packs";
import {
	listWorkspaceTemplateSetsProcedure,
	getWorkspaceTemplateSetProcedure,
	createWorkspaceTemplateSetProcedure,
	listWorkspaceTemplateSetRevisionsProcedure,
	publishWorkspaceTemplateSetRevisionProcedure,
	diffWorkspaceTemplateSetRevisionsProcedure,
	rollbackWorkspaceTemplateSetRevisionProcedure,
	deleteWorkspaceTemplateSetProcedure,
} from "./control-plane-workspace-template-sets";

/**
 * Platform cron health is Tedix's OWN infrastructure — the API Worker's fleet
 * schedules, their failure strings, and a link into the Tedix Cloudflare
 * account. `platform_cron_executions` has no org dimension, so there is nothing
 * to scope by tenant: the only correct guard is platform authority.
 *
 * This shipped on `AUTHZ.analyticsRead` (an ordinary tenant permission) with a
 * bare `requireOrgId`, which asserts the caller HAS an org and scopes nothing —
 * so every tenant's Automation page rendered our internal fleet. Deliberately
 * no `requireOrgId` here: the data is org-less and a platform principal need
 * not be acting inside a tenant.
 */
const listPlatformCronHealthProcedure = authedOs.listPlatformCronHealth
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context }) => {
		const [{ buildPlatformCronHealth }, { PLATFORM_CRON_IDS }] =
			await Promise.all([
				import("../../jobs/platform-cron-health"),
				import("../../jobs/platform-cron-definitions"),
			]);
		const [summaries, commitmentCheckpoint, dispatcher] = await Promise.all([
			listPlatformCronExecutionSummaries(context.db, PLATFORM_CRON_IDS),
			lastCommitmentWakeCheckpoint(context.db),
			readDispatcherActivity(context.db),
		]);
		return buildPlatformCronHealth({
			env: context.env,
			summaries,
			replayCheckpoints: { "commitment-wakes": commitmentCheckpoint },
			dispatcher,
		});
	});

/**
 * Report divergence between LIVE Descope RBAC and the canonical model.
 *
 * Descope mints the role/permission claims every guard authorizes against, and
 * the sync that aligns the two is run by hand — so a Console edit or a failed
 * sync is invisible until a guard denies someone. This makes it observable
 * without provisioning anything: it reads, plans, and reports.
 *
 * Platform-guarded, matching `descopeAih.auditDrift`: the Descope project is
 * shared across every tenant, so this is Tedix infrastructure state, not tenant
 * data. Deliberately uncached — it is a rarely-called operator diagnostic, and
 * a cache on a drift report is a way to be told stale news about staleness.
 */
const getDescopeRbacDriftProcedure = authedOs.getDescopeRbacDrift
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context }) => {
		const { getManagementClient } = await import("@tedix/auth/client");
		const { buildDescopeRbacPlan, summarizeDescopeRbacDrift } =
			await import("@tedix/auth/descope-rbac-sync");
		const { readDescopeRbacSnapshot } =
			await import("@tedix/auth/descope-rbac-sync-client");

		const client = getManagementClient(context.env);
		const snapshot = await readDescopeRbacSnapshot(
			client as unknown as Parameters<typeof readDescopeRbacSnapshot>[0],
		);

		return {
			checkedAt: new Date().toISOString(),
			...summarizeDescopeRbacDrift(buildDescopeRbacPlan(snapshot), snapshot),
		};
	});

/**
 * Trace one allowed retention row through copy, archive, tenant history and
 * source removal (`services/d1-retention-row-trace.ts`). The scheduled job
 * runs every active policy; this is the bounded single-row path, audited in
 * the row's organization under the trace's correlation id.
 */
const traceRetentionRowProcedure = authedOs.traceRetentionRow
	.use(AUTHZ.platformAdmin)
	.handler(async ({ input, context }) => {
		const [
			{ traceD1RetentionRow, D1RetentionRowTraceReplayError },
			{ logsDatabase },
		] = await Promise.all([
			import("../../services/d1-retention-row-trace"),
			import("../../jobs/d1-retention"),
		]);
		const logs = logsDatabase(context.env);
		const correlationId = input.correlationId ?? `trace-${crypto.randomUUID()}`;
		let receipt;
		try {
			receipt = await traceD1RetentionRow({
				db: coreQueryDb(context.env),
				logsDb: logs ? createDbQueryClient(logs) : undefined,
				bucket: context.env.TEDI_R2_BUCKET,
				input: { ...input, correlationId },
				now: new Date(),
				build: resolveWorkerRevision(context.env),
			});
		} catch (error) {
			if (error instanceof D1RetentionRowTraceReplayError)
				throw createError(ErrorCodes.CONFLICT, error.message);
			throw error;
		}
		console.log(
			JSON.stringify({
				event: "d1.retention.row_trace",
				correlationId,
				table: receipt.table,
				organizationId: receipt.organizationId,
				dryRun: receipt.dryRun,
				outcome: receipt.outcome,
				refusal: receipt.refusal,
				stoppedAt: receipt.stoppedAt,
				build: receipt.build,
				coreStore: receipt.coreStore,
				logsCopy: receipt.steps.logsCopy?.status ?? null,
				archiveSha256: receipt.steps.archive?.sha256 ?? null,
				archiveReadback: receipt.steps.archive?.readback ?? null,
				historicalRead: receipt.steps.historicalRead?.logsDb ?? null,
				sourceDeleted: receipt.steps.sourceRemoval?.deleted ?? null,
				coreAfter: receipt.steps.sourceRemoval?.core ?? null,
			}),
		);
		const actor = auditActor(context);
		await emitAuditEvent(context.db, {
			organizationId: input.organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: `d1_retention.row_trace.${receipt.dryRun ? "planned" : "applied"}`,
			resourceType: "d1_retention_row",
			resourceId: `${receipt.table}:${receipt.rowId}`,
			metadata: {
				...actor.actorMetadata,
				correlationId,
				outcome: receipt.outcome,
				refusal: receipt.refusal,
				stoppedAt: receipt.stoppedAt,
				archiveSha256: receipt.steps.archive?.sha256 ?? null,
				receiptKey: receipt.receiptKey,
			},
			ipAddress: context.headers.get("CF-Connecting-IP"),
			userAgent: context.headers.get("User-Agent"),
		});
		return receipt;
	});

const listTediControlPlaneBindingHistoryProcedure =
	authedOs.listTediControlPlaneBindingHistory
		.use(AUTHZ.settingsRead)
		.handler(async ({ input, context }) => {
			const organizationId = await assertOwnedTedi(context, input.tediId);
			return {
				data: await listTediControlPlaneBindingHistory(context.db, {
					organizationId,
					tediId: input.tediId,
				}),
			};
		});

const getEffectiveAppConfigProcedure = authedOs.getEffectiveAppConfig
	.use(AUTHZ.settingsRead)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const config = await getEffectiveActiveAppConfig(
			context.db,
			input.appId,
			orgId,
		);
		if (!config) {
			throw createError(ErrorCodes.NOT_FOUND, "App not found");
		}
		return config;
	});

export const controlPlaneContractRouter = controlPlaneOs.router({
	getDescopeRbacDrift: getDescopeRbacDriftProcedure,
	listPlatformCronHealth: listPlatformCronHealthProcedure,
	traceRetentionRow: traceRetentionRowProcedure,
	stageEventLedger: stageEventLedgerProcedure,
	listRuntimeProfiles: listRuntimeProfilesProcedure,
	getRuntimeProfile: getRuntimeProfileProcedure,
	createRuntimeProfile: createRuntimeProfileProcedure,
	listRuntimeProfileRevisions: listRuntimeProfileRevisionsProcedure,
	publishRuntimeProfileRevision: publishRuntimeProfileRevisionProcedure,
	diffRuntimeProfileRevisions: diffRuntimeProfileRevisionsProcedure,
	rollbackRuntimeProfileRevision: rollbackRuntimeProfileRevisionProcedure,
	deleteRuntimeProfile: deleteRuntimeProfileProcedure,
	listPolicyPacks: listPolicyPacksProcedure,
	getPolicyPack: getPolicyPackProcedure,
	createPolicyPack: createPolicyPackProcedure,
	listPolicyPackRevisions: listPolicyPackRevisionsProcedure,
	publishPolicyPackRevision: publishPolicyPackRevisionProcedure,
	activatePolicyPackRevision: activatePolicyPackRevisionProcedure,
	diffPolicyPackRevisions: diffPolicyPackRevisionsProcedure,
	rollbackPolicyPackRevision: rollbackPolicyPackRevisionProcedure,
	deletePolicyPack: deletePolicyPackProcedure,
	listWorkspaceTemplateSets: listWorkspaceTemplateSetsProcedure,
	getWorkspaceTemplateSet: getWorkspaceTemplateSetProcedure,
	createWorkspaceTemplateSet: createWorkspaceTemplateSetProcedure,
	listWorkspaceTemplateSetRevisions: listWorkspaceTemplateSetRevisionsProcedure,
	publishWorkspaceTemplateSetRevision:
		publishWorkspaceTemplateSetRevisionProcedure,
	diffWorkspaceTemplateSetRevisions: diffWorkspaceTemplateSetRevisionsProcedure,
	rollbackWorkspaceTemplateSetRevision:
		rollbackWorkspaceTemplateSetRevisionProcedure,
	deleteWorkspaceTemplateSet: deleteWorkspaceTemplateSetProcedure,
	listTediControlPlaneBindingHistory:
		listTediControlPlaneBindingHistoryProcedure,
	getEffectiveAppConfig: getEffectiveAppConfigProcedure,
});
