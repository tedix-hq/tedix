import {
	aggregateAppEntryMatches,
	aggregateAppLink,
} from "@tedix/db/queries/aggregate-app-links";
import { getAppsByOrganization } from "@tedix/db/queries/apps";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { insertAuditEvent } from "@tedix/db/queries/audit";
import {
	CmsDeprovisionReservationConflictError,
	getCmsDeprovisionOperationForOrganization,
	getLatestSucceededCmsDeprovisionBySlug,
	reserveCmsDeprovisionOperation,
	updateCmsDeprovisionOperation,
} from "@tedix/db/queries/cms-deprovision-operations";
import { getTenantBundleSummary } from "@tedix/db/queries/tenant-bundles";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { auditActor } from "../audit-helpers";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { inspectCmsMediaResource } from "../../services/cms-media-resources";
import { controlCmsPublishedFallback } from "../../services/cms-published-fallback";
import {
	inspectCmsProviderResources,
	readCmsContentRows,
	recoverDeletedCmsData,
} from "../../services/cms-provider-resources";
import {
	authedSitesOs,
	aggregateEntries,
	requireCmsSite,
} from "./sites-shared";

type DeprovisionReceipt = NonNullable<
	Awaited<ReturnType<typeof getCmsDeprovisionOperationForOrganization>>
>;

async function auditCmsSiteOperation(
	context: BaseContext,
	site: { id: string; organizationId: string; slug: string },
	action:
		| "cms_site.deprovision_requested"
		| "cms_site.deleted_data_recovered"
		| "cms_site.storage_read",
) {
	const { actorId, actorType } = auditActor(context);
	await insertAuditEvent(context.db, {
		// Deprovision reuses a single durable operation. Recovery and storage
		// reads execute on each call and need separate audit rows.
		...(action === "cms_site.deprovision_requested"
			? { id: `${action}:${site.id}`, ignoreDuplicates: true }
			: {}),
		organizationId: site.organizationId,
		actorId,
		actorType,
		action,
		resourceType: "cms_site",
		resourceId: site.id,
		metadata: { slug: site.slug },
	});
}

function deprovisionStatus(receipt: DeprovisionReceipt) {
	return {
		operationId: receipt.id,
		siteId: receipt.id,
		slug: receipt.slug,
		status: receipt.status,
		stage: receipt.stage,
		deleted: receipt.deleted,
		errors: receipt.errors,
	};
}

async function ensureCmsDeprovisionWorkflow(
	context: BaseContext,
	receipt: DeprovisionReceipt,
	allowRestart: boolean,
) {
	if (receipt.status === "succeeded") return receipt;
	let instance: Awaited<
		ReturnType<CloudflareEnv["CMS_DEPROVISION_WORKFLOW"]["get"]>
	> | null = null;
	try {
		instance = await context.env.CMS_DEPROVISION_WORKFLOW.get(receipt.id);
	} catch {
		// A receipt may be committed just before dispatch. Its deterministic
		// Workflow ID lets the next request safely complete that dispatch.
	}
	if (instance) {
		const native = await instance.status();
		if (native.status === "errored" || native.status === "terminated") {
			if (allowRestart) {
				await updateCmsDeprovisionOperation(context.db, {
					siteId: receipt.id,
					organizationId: receipt.organizationId,
					status: "queued",
					stage: "Retrying cleanup",
					errors: [],
				});
				await instance.restart();
			} else if (receipt.status !== "failed") {
				await updateCmsDeprovisionOperation(context.db, {
					siteId: receipt.id,
					organizationId: receipt.organizationId,
					status: "failed",
					stage: "Cleanup needs attention",
					errors: ["Cleanup stopped before a final receipt was recorded"],
				});
			}
		} else if (
			native.status === "complete" &&
			receipt.status === "failed" &&
			allowRestart
		) {
			await updateCmsDeprovisionOperation(context.db, {
				siteId: receipt.id,
				organizationId: receipt.organizationId,
				status: "queued",
				stage: "Retrying cleanup",
				errors: [],
			});
			await instance.restart();
		} else if (native.status === "complete") {
			await updateCmsDeprovisionOperation(context.db, {
				siteId: receipt.id,
				organizationId: receipt.organizationId,
				status: "failed",
				stage: "Cleanup needs attention",
				errors: ["Cleanup finished without a success receipt"],
			});
		}
		return (
			(await getCmsDeprovisionOperationForOrganization(context.db, {
				siteId: receipt.id,
				organizationId: receipt.organizationId,
			})) ?? receipt
		);
	}
	if (
		receipt.status === "queued" ||
		(receipt.status === "failed" && allowRestart)
	) {
		if (receipt.status === "failed") {
			await updateCmsDeprovisionOperation(context.db, {
				siteId: receipt.id,
				organizationId: receipt.organizationId,
				status: "queued",
				stage: "Retrying cleanup",
				errors: [],
			});
		}
		try {
			await context.env.CMS_DEPROVISION_WORKFLOW.create({
				id: receipt.id,
				params: { siteId: receipt.id, organizationId: receipt.organizationId },
			});
		} catch (error) {
			// A competing request may have created the same deterministic instance.
			try {
				await context.env.CMS_DEPROVISION_WORKFLOW.get(receipt.id);
			} catch {
				throw error;
			}
		}
	} else if (receipt.status === "running") {
		return (
			(await updateCmsDeprovisionOperation(context.db, {
				siteId: receipt.id,
				organizationId: receipt.organizationId,
				status: "failed",
				stage: "Cleanup needs attention",
				errors: ["Cleanup workflow is no longer available"],
			})) ?? receipt
		);
	}
	return (
		(await getCmsDeprovisionOperationForOrganization(context.db, {
			siteId: receipt.id,
			organizationId: receipt.organizationId,
		})) ?? receipt
	);
}

export const getDeprovisionPlanProcedure = authedSitesOs.getDeprovisionPlan
	.use(withAuthorization("apps:read", "mcp:content.read"))
	.handler(async ({ input, context }) => {
		const site = await requireCmsSite(context, input.siteId);
		const apps = await getAppsByOrganization(context.db, site.organizationId);
		const authoringApp = apps.find((app) => app.id === site.authoringAppId);
		const mcpApp = apps.find((app) => app.id === site.mcpAppId);
		const gateway = authoringApp
			? apps.find((app) =>
					aggregateEntries(app).some((entry) =>
						aggregateAppEntryMatches(entry, aggregateAppLink(authoringApp)),
					),
				)
			: null;
		const [bundle, media, provider] = await Promise.all([
			getTenantBundleSummary(context.db, site.slug),
			inspectCmsMediaResource(context.env, site.slug),
			inspectCmsProviderResources(context.env, site.slug),
		]);
		return {
			slug: site.slug,
			confirmation: site.slug,
			dependencies: [
				{
					kind: "site" as const,
					status: "present" as const,
					detail: site.name,
					destructive: true,
				},
				{
					kind: "mcp_app" as const,
					status: mcpApp ? ("present" as const) : ("absent" as const),
					detail: mcpApp?.slug ?? "No branded MCP app",
					destructive: false,
				},
				{
					kind: "authoring_app" as const,
					status: authoringApp ? ("present" as const) : ("absent" as const),
					detail: authoringApp?.slug ?? "No authoring proxy",
					destructive: true,
				},
				{
					kind: "gateway" as const,
					status: gateway ? ("present" as const) : ("absent" as const),
					detail: gateway?.slug ?? "Not attached",
					destructive: false,
				},
				{
					kind: "durable_object" as const,
					status:
						provider.durableObject.state === "present"
							? ("present" as const)
							: provider.durableObject.state === "missing"
								? ("absent" as const)
								: ("unknown" as const),
					detail: `EmDashDB storage ${site.slug}`,
					destructive: true,
				},
				{
					kind: "media" as const,
					status:
						media.state === "ready"
							? ("present" as const)
							: media.state === "missing"
								? ("absent" as const)
								: ("unknown" as const),
					detail: media.bucketName,
					destructive: true,
				},
				{
					kind: "bundles" as const,
					status:
						bundle.activeVersion === null
							? ("absent" as const)
							: ("present" as const),
					detail:
						bundle.activeVersion === null
							? "No active bundle"
							: `Active version ${bundle.activeVersion}`,
					destructive: true,
				},
				{
					kind: "theme" as const,
					status:
						provider.theme.state === "present"
							? ("present" as const)
							: provider.theme.state === "missing"
								? ("absent" as const)
								: ("unknown" as const),
					detail: provider.theme.identifier,
					destructive: false,
				},
				{
					kind: "hostname" as const,
					status: "present" as const,
					detail: site.customDomain ?? `${site.slug}.cms.tedix.dev`,
					destructive: false,
				},
			],
		};
	});

export const deprovisionSiteProcedure = authedSitesOs.deprovision
	.use(withAuthorization("settings:manage", "mcp:content.admin"))
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		let receipt = await getCmsDeprovisionOperationForOrganization(context.db, {
			siteId: input.siteId,
			organizationId,
		});
		if (!receipt) {
			const site = await requireCmsSite(context, input.siteId);
			if (input.confirmation !== site.slug)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Type ${site.slug} to confirm`,
				);
			try {
				await controlCmsPublishedFallback(
					context.env,
					site.slug,
					"block",
					"deprovision",
				);
			} catch (error) {
				console.warn("cms_deprovision_saved_pages_block_failed", {
					exception: safeExceptionTopology(error),
				});
				throw createError(
					ErrorCodes.BAD_GATEWAY,
					"Could not stop serving saved pages before cleanup, so nothing was deleted. Retry deprovision.",
				);
			}
			try {
				receipt = await reserveCmsDeprovisionOperation(context.db, {
					siteId: site.id,
					organizationId,
					slug: site.slug,
					authoringAppId: site.authoringAppId,
				});
			} catch (error) {
				if (error instanceof CmsDeprovisionReservationConflictError)
					throw createError(
						ErrorCodes.CONFLICT,
						"CMS site is being restored or changed concurrently",
					);
				throw createError(
					ErrorCodes.INTERNAL_SERVER_ERROR,
					"Could not record the CMS cleanup operation, so nothing was deleted. Retry deprovision.",
					error,
				);
			}
		}
		if (input.confirmation !== receipt.slug)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Type ${receipt.slug} to confirm`,
			);
		try {
			receipt = await ensureCmsDeprovisionWorkflow(context, receipt, true);
		} catch (error) {
			console.warn("cms_deprovision_workflow_failed", {
				exception: safeExceptionTopology(error),
			});
			throw createError(
				ErrorCodes.BAD_GATEWAY,
				"Could not start durable CMS cleanup. Retry deprovision.",
			);
		}
		await auditCmsSiteOperation(
			context,
			receipt,
			"cms_site.deprovision_requested",
		);
		return deprovisionStatus(receipt);
	});

export const getDeprovisionStatusProcedure = authedSitesOs.getDeprovisionStatus
	.use(withAuthorization("apps:read", "mcp:content.read"))
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const receipt = await getCmsDeprovisionOperationForOrganization(
			context.db,
			{
				siteId: input.siteId,
				organizationId,
			},
		);
		if (!receipt)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"CMS cleanup operation not found",
			);
		return deprovisionStatus(
			await ensureCmsDeprovisionWorkflow(context, receipt, false),
		);
	});

/** Deprovision empties the content database, but the provider keeps 30 days of
 * history. This rewinds an emptied database to just before the request. */
export const recoverDeletedCmsDataProcedure =
	authedSitesOs.recoverDeletedCmsData
		.use(withAuthorization("settings:manage", "mcp:content.admin"))
		.handler(async ({ input, context }) => {
			if (!isPlatformPrincipal(context))
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Platform administrator required to recover deleted CMS data",
				);
			const receipt = await getLatestSucceededCmsDeprovisionBySlug(
				context.db,
				input.slug,
			);
			if (!receipt || receipt.organizationId !== requireOrgId(context))
				throw createError(
					ErrorCodes.NOT_FOUND,
					"No finished deprovision for this CMS site",
				);
			let recovery;
			try {
				recovery = await recoverDeletedCmsData(context.env, receipt.slug);
			} catch (error) {
				console.warn("cms_deleted_data_recovery_failed", {
					exception: safeExceptionTopology(error),
				});
				throw createError(ErrorCodes.BAD_GATEWAY, "CMS data recovery failed.");
			}
			await auditCmsSiteOperation(
				context,
				receipt,
				"cms_site.deleted_data_recovered",
			);
			return { slug: receipt.slug, ...recovery };
		});

/** A site without a working bundle cannot serve its own export; this reads its
 * content tables from storage instead. */
export const readCmsContentRowsProcedure = authedSitesOs.readCmsContentRows
	.use(withAuthorization("settings:manage", "mcp:content.admin"))
	.handler(async ({ input, context }) => {
		if (!isPlatformPrincipal(context))
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Platform administrator required to read CMS storage",
			);
		const site = await requireCmsSite(context, input.siteId);
		let content;
		try {
			content = await readCmsContentRows(
				context.env,
				site.slug,
				input.table
					? { table: input.table, offset: input.offset, limit: input.limit }
					: undefined,
			);
		} catch (error) {
			console.warn("cms_storage_read_failed", {
				exception: safeExceptionTopology(error),
			});
			throw createError(ErrorCodes.BAD_GATEWAY, "CMS storage read failed.");
		}
		await auditCmsSiteOperation(context, site, "cms_site.storage_read");
		return { slug: site.slug, ...content };
	});
