import { z } from "zod";
import { JsonRecordSchema } from "./work-item-fields";

/**
 * The template, app run, file comment, sharing and website actions workspace chat can take as the
 * person who sent the message. Each one is a named product action; the API
 * runs it through the same procedure the matching screen calls.
 */
export const WORKSPACE_CHAT_ACTIONS = [
	"apps.starters",
	"apps.template",
	"apps.addTemplate",
	"apps.templateUpdate",
	"apps.prepareTemplateUpdate",
	"apps.runHistory",
	"apps.triggers",
	"apps.setTrigger",
	"apps.deleteArchived",
	"blueprints.gallery",
	"blueprints.galleryPage",
	"blueprints.list",
	"blueprints.get",
	"blueprints.versions",
	"blueprints.check",
	"blueprints.install",
	"blueprints.installFromGallery",
	"blueprints.saveWorkspace",
	"blueprints.publish",
	"blueprints.setVisibility",
	"blueprints.archive",
	"blueprints.restore",
	"blueprints.deleteArchived",
	"blueprints.exportFile",
	"blueprints.importFile",
	"outputs.comments",
	"outputs.comment",
	"outputs.resolveComment",
	"sharing.people",
	"sharing.addPerson",
	"sharing.removePerson",
	"sharing.clientShares",
	"sharing.previewClientShare",
	"sharing.previewClientFile",
	"sharing.grantClientShare",
	"sharing.revokeClientShare",
	"sites.list",
	"sites.createWebsite",
	"sites.pages",
	"sites.pageDraft",
	"sites.editPageDraft",
	"sites.previewPageDraft",
	"sites.publishPage",
	"sites.upsertDocsSite",
	"sites.importRepository",
	"sites.domain",
	"sites.connectDomain",
	"sites.verifyDomain",
	"sites.removeDomain",
	"sites.docs",
	"sites.buildDocs",
	"sites.previewDocs",
	"sites.publishDocs",
	"sites.rollbackDocs",
	"sites.docsChange",
	"sites.previewDocsChange",
	"sites.commitDocsChange",
	"sites.searchAnalytics",
	"sites.indexing",
	"sites.sitemaps",
	"sites.submitSitemap",
	"sites.readiness",
	"sites.contentSources",
	"sites.addContentSource",
	"sites.refreshContentSource",
	"sites.removeContentSource",
] as const;

export type WorkspaceChatActionName = (typeof WORKSPACE_CHAT_ACTIONS)[number];

/** Only the workspace store supplies the sender and turn, never sandbox code. */
export const WorkspaceChatActionRequestSchema = z.strictObject({
	organizationId: z.string().min(1),
	workspaceId: z.uuid(),
	turnId: z.uuid(),
	userId: z.string().min(1),
	/** The tedi the person asked, when it was not the workspace agent. */
	tediId: z.string().min(1).optional(),
	/** `describe` names what the action would change, for its approval card. */
	phase: z.enum(["describe", "run"]),
	action: z.enum(WORKSPACE_CHAT_ACTIONS),
	input: JsonRecordSchema,
});
export type WorkspaceChatActionRequest = z.infer<
	typeof WorkspaceChatActionRequestSchema
>;

/** `refused` means the product turned the action down before changing anything. */
export type WorkspaceChatActionResult =
	| { status: "ok"; value: unknown }
	| { status: "refused"; message: string };

export const AppTemplateRefSchema = z.strictObject({
	blueprintId: z.uuid(),
	/** The shared gallery, or this organization's own published templates. */
	from: z.enum(["gallery", "organization"]).default("gallery"),
});

/** Adds the one app of a template to the chat's workspace. */
export const AddAppTemplateInputSchema = AppTemplateRefSchema.extend({
	name: z.string().trim().min(1).max(200).optional(),
	/** Sheet file ids by template slot. */
	sheets: z.record(z.string(), z.uuid()).default({}),
	/** The linked Work area's source id, for a template that shows one. */
	areaResourceId: z.uuid().optional(),
});

export const AddWorkspaceAppTemplateInputSchema =
	AddAppTemplateInputSchema.extend({
		workspaceId: z.uuid(),
	});
