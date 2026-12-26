import { SiteThemeCandidateSchema } from "../schemas/site-theme-candidate";
import {
	SiteVersionAlertSchema,
	SiteVersionReportSchema,
} from "../schemas/site-versions";
import { CMS_TEMPLATE_SLUGS } from "../schemas/cms-template";
import { CmsTemplateUpstreamReportSchema } from "../schemas/cms-template-upstream";
import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import * as z from "zod";

import {
	CmsEditorProposalInputSchema,
	CmsEditorProposalOutputSchema,
} from "../schemas/cms-editor-proposals";

const SiteIdParamSchema = z.object({ siteId: z.uuid() });
const CmsDomainClaimInputSchema = SiteIdParamSchema.extend({
	claimId: z.uuid(),
});
const CmsDomainStatusSchema = z.object({
	claimId: z.uuid(),
	hostname: z.string(),
	status: z.enum(["pending", "provisioning", "active", "removing"]),
	isZoneApex: z.boolean(),
	txtName: z.string(),
	txtValue: z.string(),
	cnameTarget: z.string(),
	providerStatus: z.string().nullable(),
	sslStatus: z.string().nullable(),
	validationRecords: z.array(
		z.object({
			type: z.enum(["TXT", "CNAME"]),
			name: z.string(),
			value: z.string(),
		}),
	),
});

const SiteResourceSchema = z.object({
	kind: z.enum([
		"site_record",
		"durable_object",
		"media",
		"release",
		"authoring_proxy",
		"mcp_app",
		"domain",
		"source",
	]),
	state: z.enum(["ready", "missing", "optional", "unknown"]),
	identifier: z.string(),
	requiredForRecovery: z.boolean(),
});

const RecoveryPointSchema = z.object({
	id: z.string(),
	label: z.string(),
	createdAt: z.string(),
	active: z.boolean(),
});

const SiteRecoveryManifestSchema = z.object({
	siteId: z.uuid(),
	type: z.enum(["cms", "docs"]),
	slug: z.string(),
	status: z.enum(["active", "paused", "provisioning"]),
	capturedAt: z.string(),
	recoverable: z.boolean(),
	blockers: z.array(z.string()),
	resources: z.array(SiteResourceSchema),
	recoveryPoints: z.array(RecoveryPointSchema),
	themeCandidates: z.array(SiteThemeCandidateSchema).optional(),
});

const CmsRecoveryCaptureSchema = z.object({
	siteId: z.uuid(),
	captureId: z.uuid(),
	status: z.string(),
	capturedAt: z.string().optional(),
	retainUntil: z.string().optional(),
	bundle: z.object({ version: z.number().int(), etag: z.string() }).optional(),
	media: z
		.object({ count: z.number().int(), bytes: z.number().int() })
		.optional(),
});

const CmsSiteRestoreSchema = z.object({
	siteId: z.uuid(),
	captureId: z.uuid(),
	generation: z.uuid(),
	phase: z.enum([
		"claimed",
		"fenced",
		"drained",
		"undo-captured",
		"target-schedule-intent",
		"target-scheduled",
		"target-sql-verified",
		"target-media-verified",
		"undo-schedule-intent",
		"undo-scheduled",
		"undo-sql-verified",
		"undo-media-verified",
		"release-intent",
		"released",
		"held",
	]),
	createdAt: z.string(),
	updatedAt: z.string(),
	errorCode: z.string().optional(),
});

export const SiteSummarySchema = z.object({
	id: z.uuid(),
	type: z.enum(["cms", "docs"]),
	slug: z.string(),
	name: z.string(),
	description: z
		.string()
		.nullable()
		.describe("Null when the owner has not supplied a description"),
	status: z.enum(["active", "paused", "provisioning"]),
	url: z.string().url(),
	editorUrl: z
		.url()
		.nullable()
		.describe(
			"CMS admin on the site's platform host; opening it signs the browser in. Null for documentation sites",
		),
	accessMode: z
		.enum(["public", "organization"])
		.nullable()
		.describe("Documentation site access policy; null for CMS sites"),
	customDomain: z
		.string()
		.nullable()
		.describe("Null when the platform hostname is canonical"),
	changedAt: z.string().nullable().optional(),
	activeRevisionId: z
		.string()
		.nullable()
		.describe(
			"Live website version or documentation build; null before publication",
		),
	mcpAppId: z
		.uuid()
		.nullable()
		.describe("Optional independently managed branded MCP app"),
	authoringAppId: z
		.uuid()
		.nullable()
		.describe("Optional CMS authoring proxy managed with the site lifecycle"),
});

const DependencySchema = z.object({
	kind: z.enum([
		"site",
		"mcp_app",
		"authoring_app",
		"gateway",
		"durable_object",
		"media",
		"bundles",
		"theme",
		"sandbox",
		"hostname",
	]),
	status: z.enum(["present", "absent", "unknown"]),
	detail: z.string(),
	destructive: z.boolean(),
});

const SiteDeprovisionStatusSchema = z.object({
	operationId: z.uuid(),
	siteId: z.uuid(),
	slug: z.string(),
	status: z.enum(["queued", "running", "succeeded", "failed"]),
	stage: z.string(),
	deleted: z.array(z.string()),
	errors: z.array(z.string()),
});

export const sitesContract = oc.errors(baseErrors).router({
	proposeCmsEditorDraft: oc
		.route({
			method: "POST",
			path: "/{siteId}/editor-proposals",

			summary: "Propose edits to an unsaved CMS draft",
			mcp: { scope: "mcp:content.write" },
		})
		.input(CmsEditorProposalInputSchema)
		.output(CmsEditorProposalOutputSchema),

	createCms: oc
		.route({
			method: "POST",
			path: "/cms/create",

			summary: "Create a CMS site; its first theme deploy enables authoring",
		})
		.input(
			z
				.object({
					slug: z
						.string()
						.min(1)
						.max(63)
						.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
					name: z.string().min(1).max(100),
					templateSlug: z.enum(CMS_TEMPLATE_SLUGS).default("marketing"),
				})
				.strict(),
		)
		.output(
			z.object({
				siteId: z.uuid(),
				slug: z.string(),
				url: z.url(),
				readyForAuthoring: z.boolean(),
				published: z.boolean(),
				/** What the caller must do before content tools work, if anything. */
				nextStep: z.string().nullable(),
			}),
		),
	registerCms: oc
		.route({
			method: "POST",
			path: "/cms",

			summary: "Register a provisioned CMS site",
			mcp: { audience: "platform" },
		})
		.input(
			z
				.object({
					slug: z
						.string()
						.min(1)
						.max(63)
						.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
					name: z.string().min(1).max(100),
					authoringAppId: z.uuid(),
					templateSlug: z.enum(CMS_TEMPLATE_SLUGS).default("marketing"),
					customDomain: z
						.string()
						.max(253)
						.regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/)
						.optional()
						.describe(
							"A Tedix platform hostname; omit to use the site's CMS hostname. Customer domains use beginCmsDomain.",
						),
				})
				.strict(),
		)
		.output(z.object({ siteId: z.uuid(), slug: z.string(), url: z.url() })),
	moveCms: oc
		.route({
			mcp: {
				tool: "move_cms_site",
				kind: "destructive",
			},
			method: "POST",
			path: "/cms/{siteId}/move",

			summary: "Move a CMS site to another organization",
		})
		.input(
			SiteIdParamSchema.extend({
				targetOrganizationId: z.uuid(),
				confirmation: z.string().min(1),
			}),
		)
		.output(
			z.object({
				siteId: z.uuid(),
				slug: z.string(),
				organizationId: z.uuid(),
				authoringAppId: z.uuid(),
				gatewayLinked: z.boolean(),
			}),
		),
	updateCmsDomain: oc
		.route({
			method: "POST",
			path: "/cms/{siteId}/domain",

			summary: "Update a provisioned CMS site's canonical hostname",
			mcp: { audience: "platform" },
		})
		.input(
			SiteIdParamSchema.extend({
				customDomain: z
					.string()
					.max(253)
					.regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/)
					.nullable()
					.describe(
						"A Tedix platform hostname; null restores the site's CMS hostname. Customer domains use beginCmsDomain.",
					),
			}).strict(),
		)
		.output(z.object({ siteId: z.uuid(), slug: z.string(), url: z.url() })),
	beginCmsDomain: oc
		.route({
			method: "POST",
			path: "/cms/{siteId}/domain-claims",

			summary: "Begin a verified CMS custom-domain claim",
		})
		.input(
			SiteIdParamSchema.extend({
				hostname: z.string().min(4).max(253),
				redirectToApex: z.boolean().optional(),
			}).strict(),
		)
		.output(CmsDomainStatusSchema),
	getCmsDomain: oc
		.route({
			method: "GET",
			path: "/cms/{siteId}/domain-claims",

			summary: "Inspect a CMS custom-domain claim",
		})
		.input(SiteIdParamSchema.extend({ redirectToApex: z.boolean().optional() }))
		.output(CmsDomainStatusSchema.nullable()),
	verifyCmsDomain: oc
		.route({
			method: "POST",
			path: "/cms/{siteId}/domain-claims/{claimId}/verify",

			summary: "Verify and activate a CMS custom domain",
		})
		.input(CmsDomainClaimInputSchema)
		.output(CmsDomainStatusSchema),
	removeCmsDomain: oc
		.route({
			method: "DELETE",
			path: "/cms/{siteId}/domain-claims/{claimId}",

			summary: "Remove a CMS custom domain",
		})
		.input(CmsDomainClaimInputSchema)
		.output(z.object({ removed: z.boolean() })),
	list: oc
		.route({
			mcp: { tool: "list_sites", kind: "read" },
			method: "GET",
			path: "/sites",

			summary: "List owned sites",
		})
		.input(z.object({}).strict().optional())
		.output(
			z.object({
				sites: z.array(SiteSummarySchema),
				versionAlerts: z.array(SiteVersionAlertSchema).optional(),
				cmsCustomDomainsEnabled: z.boolean(),
				cmsSiteQuota: z.object({
					used: z.number().int().nonnegative(),
					limit: z.number().int().min(-1),
				}),
			}),
		),
	getRecoveryManifest: oc
		.route({
			mcp: { tool: "get_site_recovery_manifest", kind: "read" },
			method: "GET",
			path: "/{siteId}/recovery-manifest",

			summary: "Inspect a site recovery manifest",
		})
		.input(SiteIdParamSchema)
		.output(SiteRecoveryManifestSchema),
	startCmsRecoveryCapture: oc
		.route({
			mcp: { kind: "write" },
			method: "POST",
			path: "/cms/{siteId}/recovery-captures",

			summary: "Capture a private CMS recovery point",
		})
		.input(SiteIdParamSchema)
		.output(CmsRecoveryCaptureSchema),
	getCmsRecoveryCapture: oc
		.route({
			mcp: { kind: "read" },
			method: "GET",
			path: "/cms/{siteId}/recovery-captures/{captureId}",

			summary: "Inspect a CMS recovery capture",
		})
		.input(SiteIdParamSchema.extend({ captureId: z.uuid() }))
		.output(CmsRecoveryCaptureSchema),
	purgeCmsRecoveryCapture: oc
		.route({
			mcp: { kind: "destructive" },
			method: "DELETE",
			path: "/cms/{siteId}/recovery-captures/{captureId}",

			summary: "Purge a private CMS recovery capture",
		})
		.input(
			SiteIdParamSchema.extend({
				captureId: z.uuid(),
				confirmation: z.string().min(1),
			}),
		)
		.output(CmsRecoveryCaptureSchema),
	startCmsSiteRestore: oc
		.route({
			mcp: { kind: "destructive" },
			method: "POST",
			path: "/cms/{siteId}/site-restores",

			summary: "Start an exact-capture CMS site restore",
		})
		.input(
			SiteIdParamSchema.extend({
				captureId: z.uuid(),
				confirmation: z.string().min(1),
				mode: z.enum(["restore", "roundtrip"]).default("restore"),
			}),
		)
		.output(CmsSiteRestoreSchema),
	getCmsSiteRestore: oc
		.route({
			mcp: { kind: "read" },
			method: "GET",
			path: "/cms/{siteId}/site-restores/{generation}",

			summary: "Inspect a CMS site restore operation",
		})
		.input(SiteIdParamSchema.extend({ generation: z.uuid() }))
		.output(CmsSiteRestoreSchema),
	setLifecycle: oc
		.route({
			mcp: {
				hidden: true,
				retired: true,
				tool: "set_site_lifecycle",
				kind: "write",
			},
			method: "POST",
			path: "/{siteId}/lifecycle",

			summary: "Archive or restore a site",
		})
		.input(
			SiteIdParamSchema.extend({
				action: z.enum(["archive", "restore"]),
				confirmation: z.string().min(1),
			}),
		)
		.output(
			z.object({
				siteId: z.uuid(),
				slug: z.string(),
				type: z.enum(["cms", "docs"]),
				status: z.enum(["active", "paused"]),
			}),
		),
	getReconciliation: oc
		.route({
			mcp: { tool: "get_site_reconciliation", kind: "read" },
			method: "GET",
			path: "/reconciliation",

			summary: "Get the latest owned-site reconciliation",
		})
		.input(z.object({}).strict().optional())
		.output(
			z
				.object({
					runId: z.uuid(),
					source: z.enum(["manual", "scheduled"]),
					checkedAt: z.string(),
					sitesChecked: z.number().int().nonnegative(),
					issues: z.array(
						z.object({
							siteId: z.uuid(),
							slug: z.string(),
							type: z.enum(["cms", "docs"]),
							code: z.string(),
							severity: z.enum(["warning", "error"]),
							detail: z.string(),
						}),
					),
				})
				.nullable(),
		),
	runReconciliation: oc
		.route({
			mcp: { tool: "run_site_reconciliation", kind: "write" },
			method: "POST",
			path: "/reconciliation",

			summary: "Check owned sites and optionally file package upgrade Work",
		})
		.input(
			z
				.object({
					checkVersions: z.boolean().optional(),
					checkUpstreamTemplates: z.boolean().optional(),
				})
				.strict(),
		)
		.output(
			z.object({
				runId: z.uuid(),
				source: z.literal("manual"),
				versionReports: z.array(SiteVersionReportSchema).optional(),
				templateUpstreamReports: z
					.array(CmsTemplateUpstreamReportSchema)
					.optional(),
				checkedAt: z.string(),
				sitesChecked: z.number().int().nonnegative(),
				issues: z.array(
					z.object({
						siteId: z.uuid(),
						slug: z.string(),
						type: z.enum(["cms", "docs"]),
						code: z.string(),
						severity: z.enum(["warning", "error"]),
						detail: z.string(),
					}),
				),
			}),
		),
	repairCmsMedia: oc
		.route({
			method: "POST",
			path: "/cms/{slug}/resources/media/repair",

			summary: "Ensure a CMS site's media bucket exists",
			mcp: { hidden: true, retired: true },
		})
		.input(
			z.object({
				slug: z
					.string()
					.min(1)
					.max(63)
					.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
			}),
		)
		.output(
			z.object({
				siteId: z.uuid(),
				slug: z.string(),
				bucketName: z.string(),
				created: z.boolean(),
				state: z.literal("ready"),
			}),
		),
	getDeprovisionPlan: oc
		.route({
			mcp: { tool: "get_site_deprovision_plan", kind: "read" },
			method: "GET",
			path: "/{siteId}/deprovision-plan",

			summary: "Inspect a CMS site deprovision plan",
		})
		.input(SiteIdParamSchema)
		.output(
			z.object({
				slug: z.string(),
				confirmation: z.string(),
				dependencies: z.array(DependencySchema),
			}),
		),
	deprovision: oc
		.route({
			mcp: { tool: "deprovision_site", kind: "destructive" },
			method: "DELETE",
			path: "/{siteId}",

			summary: "Deprovision a CMS site",
		})
		.input(SiteIdParamSchema.extend({ confirmation: z.string().min(1) }))
		.output(SiteDeprovisionStatusSchema),
	readCmsContentRows: oc
		.route({
			mcp: { kind: "read" },
			method: "GET",
			path: "/cms/{siteId}/content-rows",

			summary: "Read a CMS site's content tables from storage",
		})
		.input(
			SiteIdParamSchema.extend({
				table: z
					.string()
					.regex(/^[a-z_][a-z0-9_]*$/)
					.optional(),
				offset: z.number().int().nonnegative().default(0),
				limit: z.number().int().min(1).max(50).default(10),
			}).strict(),
		)
		.output(
			z.object({
				slug: z.string(),
				tables: z.record(z.string(), z.number()).optional(),
				rows: z.array(z.record(z.string(), z.unknown())).optional(),
			}),
		),
	recoverDeletedCmsData: oc
		.route({
			mcp: { kind: "write" },
			method: "POST",
			path: "/cms/recover-deleted",

			summary: "Recover a deprovisioned CMS site's content database",
		})
		.input(
			z
				.object({
					slug: z
						.string()
						.min(1)
						.max(63)
						.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
				})
				.strict(),
		)
		.output(
			z.object({
				slug: z.string(),
				restoredTo: z.string(),
				storageState: z.enum(["present", "missing"]),
			}),
		),
	getDeprovisionStatus: oc
		.route({
			mcp: { tool: "get_site_deprovision_status", kind: "read" },
			method: "GET",
			path: "/{siteId}/deprovision-status",

			summary: "Read a CMS deprovision operation receipt",
		})
		.input(SiteIdParamSchema)
		.output(SiteDeprovisionStatusSchema),
});

export type SitesContract = typeof sitesContract;
