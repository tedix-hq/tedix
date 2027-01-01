import {
	commentPlaceLabel,
	commentQuote,
} from "@tedix/api-contract/utils/comment-place";
import { type AnyProcedure, call, ORPCError } from "@orpc/server";
import {
	type WorkspaceChatActionName,
	WorkspaceChatActionRequestSchema,
	type WorkspaceChatActionResult,
} from "@tedix/api-contract/schemas/workspace-chat-action";
import {
	describeValidationIssues,
	enrichInputValidationError,
} from "../rpc/input-validation-error";
import {
	type BaseContext,
	CLIENT_ERROR_CODES,
	createError,
	ErrorCodes,
} from "../rpc/orpc";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import { OsClientShareReviewSchema } from "@tedix/api-contract/schemas/os-share-links";
import type {
	OsShareInvitee,
	OsShareLink,
} from "@tedix/api-contract/schemas/os-share-links";
import type { OsOutputCommentList } from "@tedix/api-contract/schemas/os-output-comments";
import { z, ZodError } from "zod";
import { workspaceSenderContext } from "./workspace-sender";

type Input = Record<string, unknown>;

/** Why the product turned the action down, or null when the outcome is unknown. */
function refusal(error: unknown): string | null {
	if (error instanceof ZodError)
		return `Invalid arguments: ${describeValidationIssues(error.issues)}`;
	const named = enrichInputValidationError(error);
	return named instanceof ORPCError && CLIENT_ERROR_CODES.has(named.code)
		? named.message
		: null;
}

interface ActionCall {
	context: BaseContext;
	workspaceId: string;
	input: Input;
	/** Calls one product procedure as the sender; its contract checks the input. */
	run(procedure: AnyProcedure, input: Input): Promise<any>;
}

/** Chat says `appId`; the procedures say `gadgetId`, always in this workspace. */
function appInput({ input, workspaceId }: ActionCall): Input {
	const { appId, ...rest } = input;
	return { ...rest, gadgetId: appId, workspaceId };
}

const RUN_HISTORY_LIMIT = 20;

async function appAction(name: WorkspaceChatActionName, request: ActionCall) {
	const { context, workspaceId, input, run } = request;
	switch (name) {
		case "apps.starters": {
			const { blueprintRouter } =
				await import("../rpc/routers/os-workspace-blueprint-router");
			return run(blueprintRouter.appStarters, input);
		}
		case "apps.template": {
			const { describeAppTemplate } = await import("./workspace-app-template");
			return describeAppTemplate(context, input);
		}
		case "apps.addTemplate": {
			const { osWorkspacesContractRouter } =
				await import("../rpc/routers/os-workspaces");
			const { gadget, revision, openSlots } = await run(
				osWorkspacesContractRouter.gadgets.addTemplate,
				{ ...input, workspaceId },
			);
			return {
				id: gadget.id,
				name: gadget.name,
				revision: revision.revision,
				revisionId: revision.id,
				openSlots,
			};
		}
		case "apps.templateUpdate":
		case "apps.prepareTemplateUpdate": {
			const { osCollaborationProcedures } =
				await import("../rpc/routers/os-workspace-collaboration");
			return run(
				name === "apps.templateUpdate"
					? osCollaborationProcedures.previewBlueprintAppUpdate
					: osCollaborationProcedures.createBlueprintAppUpdate,
				appInput(request),
			);
		}
		case "apps.triggers":
		case "apps.setTrigger": {
			const { createOsAppRuntimeRouter } =
				await import("../rpc/routers/os-app-runtime");
			const runtime = createOsAppRuntimeRouter();
			if (name === "apps.setTrigger")
				return run(runtime.setTriggerEnabled, appInput(request));
			return (await run(runtime.listTriggers, appInput(request))).items;
		}
		case "apps.runHistory":
		case "apps.deleteArchived": {
			const { osWorkspacesContractRouter } =
				await import("../rpc/routers/os-workspaces");
			return name === "apps.deleteArchived"
				? run(osWorkspacesContractRouter.gadgets.delete, appInput(request))
				: run(osWorkspacesContractRouter.executions.list, {
						limit: RUN_HISTORY_LIMIT,
						...appInput(request),
					});
		}
	}
	throw new Error(`Unknown app action ${name}`);
}

async function blueprintAction(
	name: WorkspaceChatActionName,
	{ workspaceId, input, run }: ActionCall,
) {
	const { blueprintRouter } =
		await import("../rpc/routers/os-workspace-blueprint-router");
	switch (name) {
		case "blueprints.gallery":
			return (await run(blueprintRouter.gallery, input)).items;
		case "blueprints.galleryPage":
			return (await run(blueprintRouter.galleryPage, input)).blueprint;
		case "blueprints.list":
			return run(blueprintRouter.list, input);
		case "blueprints.get":
			return run(blueprintRouter.get, input);
		case "blueprints.versions":
			return run(blueprintRouter.revisions, input);
		case "blueprints.check":
			return (await run(blueprintRouter.preflight, input)).preflight;
		case "blueprints.install":
		case "blueprints.installFromGallery": {
			const made = await run(
				name === "blueprints.install"
					? blueprintRouter.instantiate
					: blueprintRouter.instantiateFromGallery,
				input,
			);
			return {
				workspace: { id: made.workspace.id, name: made.workspace.name },
				blueprintId: made.blueprint.id,
				apps: made.gadgets.map(
					({ gadget }: { gadget: { id: string; name: string } }) => ({
						id: gadget.id,
						name: gadget.name,
					}),
				),
				installed: made.installed,
				preflight: made.preflight,
			};
		}
		case "blueprints.saveWorkspace": {
			const saved = await run(blueprintRouter.saveWorkspace, {
				...input,
				workspaceId,
			});
			return {
				blueprint: saved.blueprint,
				revisionId: saved.revision.id,
				revision: saved.revision.revision,
			};
		}
		case "blueprints.publish": {
			const published = await run(blueprintRouter.publish, input);
			return {
				blueprint: published.blueprint,
				revisionId: published.revision.id,
				revision: published.revision.revision,
			};
		}
		case "blueprints.setVisibility":
			return (await run(blueprintRouter.setVisibility, input)).blueprint;
		case "blueprints.archive":
			return (await run(blueprintRouter.archive, input)).blueprint;
		case "blueprints.restore":
			return (await run(blueprintRouter.restore, input)).blueprint;
		case "blueprints.deleteArchived":
			return run(blueprintRouter.delete, input);
		case "blueprints.exportFile":
			return (await run(blueprintRouter.export, input)).export;
		case "blueprints.importFile": {
			const imported = await run(blueprintRouter.import, input);
			return {
				blueprint: imported.blueprint,
				revisionId: imported.revision.id,
				revision: imported.revision.revision,
			};
		}
	}
	throw new Error(`Unknown template action ${name}`);
}

async function ownSite(request: ActionCall, siteId: unknown) {
	const sites = (await websiteAction("sites.list", request)) as Array<{
		id: string;
		name: string;
		url: string;
	}>;
	return sites.find((site) => site.id === siteId);
}

async function websiteAction(name: WorkspaceChatActionName, call: ActionCall) {
	const { input, run } = call;
	switch (name) {
		case "sites.pages":
		case "sites.pageDraft":
		case "sites.editPageDraft":
		case "sites.previewPageDraft":
		case "sites.publishPage": {
			const { workspaceWebsitePage } = await import("./workspace-website-page");
			return workspaceWebsitePage(call.context, { action: name, input });
		}
		case "sites.list":
		case "sites.createWebsite":
		case "sites.domain":
		case "sites.connectDomain":
		case "sites.verifyDomain":
		case "sites.removeDomain": {
			const { sitesContractRouter: sites } =
				await import("../rpc/routers/sites");
			switch (name) {
				case "sites.list":
					return (await run(sites.list, {})).sites;
				case "sites.createWebsite":
					return run(sites.createCms, input);
				case "sites.domain":
					return run(sites.getCmsDomain, input);
				case "sites.connectDomain":
					return run(sites.beginCmsDomain, input);
				case "sites.verifyDomain":
					return run(sites.verifyCmsDomain, input);
				case "sites.removeDomain":
					return run(sites.removeCmsDomain, input);
			}
			break;
		}
		case "sites.docs":
		case "sites.upsertDocsSite":
		case "sites.importRepository":
		case "sites.buildDocs":
		case "sites.previewDocs":
		case "sites.publishDocs":
		case "sites.rollbackDocs":
		case "sites.docsChange":
		case "sites.previewDocsChange":
		case "sites.commitDocsChange": {
			const { docsContractRouter: docs } = await import("../rpc/routers/docs");
			switch (name) {
				case "sites.docs":
					return run(docs.getWorkspace, input);
				case "sites.upsertDocsSite":
					return run(docs.upsertSite, input);
				case "sites.importRepository":
					return run(docs.importRepository, input);
				case "sites.buildDocs":
					return run(docs.startBuild, input);
				case "sites.previewDocs":
					return run(docs.getPreviewLink, input);
				case "sites.publishDocs":
					return run(docs.publishBuild, input);
				case "sites.rollbackDocs":
					return run(docs.rollbackBuild, input);
				case "sites.docsChange":
					return run(docs.getDiff, input);
				case "sites.previewDocsChange":
					return run(docs.validateChange, input);
				case "sites.commitDocsChange":
					return run(docs.commitChange, input);
			}
			break;
		}
		case "sites.searchAnalytics":
		case "sites.indexing":
		case "sites.sitemaps":
		case "sites.submitSitemap": {
			const { seoContractRouter: seo } = await import("../rpc/routers/seo");
			switch (name) {
				case "sites.searchAnalytics":
					return run(seo.querySearchAnalytics, input);
				case "sites.indexing":
					return run(seo.getIndexingStatus, input);
				case "sites.sitemaps":
					return run(seo.listSitemaps, input);
				case "sites.submitSitemap":
					return run(seo.submitSitemap, input);
			}
			break;
		}
		case "sites.readiness": {
			// Chat can scan a site it can open, using the site's stored URL.
			const { siteId, profile } = input;
			if (typeof siteId !== "string" || !siteId)
				throw createError(ErrorCodes.BAD_REQUEST, "Choose a site to scan.");
			const { aeoContractRouter } = await import("../rpc/routers/aeo");
			return run(aeoContractRouter.scanHostname, { siteId, profile });
		}
		case "sites.contentSources":
		case "sites.addContentSource":
		case "sites.refreshContentSource":
		case "sites.removeContentSource": {
			const { contentContractRouter: content } =
				await import("../rpc/routers/content");
			switch (name) {
				case "sites.contentSources":
					return (await run(content.listSources, input)).sources;
				case "sites.addContentSource":
					return (await run(content.addSource, input)).source;
				case "sites.refreshContentSource":
					return run(content.ingestSource, input);
				case "sites.removeContentSource":
					return run(content.removeSource, input);
			}
		}
	}
	throw new Error(`Unknown website action ${name}`);
}

async function outputCommentAction(
	name: WorkspaceChatActionName,
	{ context, workspaceId, input, run }: ActionCall,
) {
	const { osWorkspacesContractRouter } =
		await import("../rpc/routers/os-workspaces");
	const { outputs } = osWorkspacesContractRouter;
	const { requireOutput } = await import("../rpc/routers/workspace-guards");
	const output = await requireOutput(context, z.uuid().parse(input.outputId));
	// People who can open this chat may not hold the sender's other files.
	if (output.workspaceId !== workspaceId)
		throw createError(
			ErrorCodes.NOT_FOUND,
			"This file is not in this workspace",
		);
	if (name === "outputs.comment") return run(outputs.addComment, input);
	if (name === "outputs.resolveComment")
		return run(outputs.resolveComment, input);
	const { threads, canComment, clientAnswers }: OsOutputCommentList = await run(
		outputs.listComments,
		input,
	);
	return {
		canComment,
		...(clientAnswers?.length
			? {
					clientAnswers: clientAnswers.map(({ comment, ...answer }) => ({
						...answer,
						comment: wrapUntrustedInput(comment, "client_answer"),
					})),
				}
			: {}),
		threads: threads.map((thread) => ({
			threadId: thread.id,
			place: commentPlaceLabel(thread.anchor) ?? null,
			text: commentQuote(thread.anchor),
			present: thread.present,
			resolvedAt: thread.resolvedAt,
			comments: thread.comments.map((row) => ({
				author: row.authorName,
				body: wrapUntrustedInput(row.body, "file_comment"),
				createdAt: row.createdAt,
			})),
		})),
	};
}

/** The file, app or folder of this workspace a sharing action names. */
async function sharedThing({ context, workspaceId, input }: ActionCall) {
	const { outputId, appId, folderPath } = z
		.object({
			outputId: z.uuid().optional(),
			appId: z.uuid().optional(),
			folderPath: z.string().min(1).optional(),
		})
		.refine(
			(row) =>
				[row.outputId, row.appId, row.folderPath].filter(Boolean).length === 1,
			"Give exactly one of outputId, appId and folderPath",
		)
		.parse(input);
	const target = folderPath
		? { resourceType: "folder" as const, resourceId: workspaceId, folderPath }
		: {
				resourceType: outputId ? ("output" as const) : ("gadget" as const),
				resourceId: (outputId ?? appId)!,
			};
	const { requireResource } = await import("../rpc/routers/share-link-guards");
	const { resource, title, isPrivate } = await requireResource(
		context,
		target.resourceType,
		target.resourceId,
		folderPath,
	);
	// People who can open this chat may not hold the sender's other files.
	if (
		("workspaceId" in resource ? resource.workspaceId : resource.id) !==
		workspaceId
	)
		throw createError(ErrorCodes.NOT_FOUND, "This is not in this workspace");
	return { target, title: folderPath ?? title, isPrivate };
}

async function sharingAction(name: WorkspaceChatActionName, call: ActionCall) {
	const { input, run, workspaceId } = call;
	const { osSharesContractRouter } = await import("../rpc/routers/os-shares");
	const { shares } = osSharesContractRouter;
	switch (name) {
		case "sharing.clientShares":
			return run(shares.client.list, { workspaceId });
		case "sharing.previewClientShare":
			return run(shares.client.preview, { ...input, workspaceId });
		case "sharing.previewClientFile":
			return run(shares.client.previewFile, { ...input, workspaceId });
		case "sharing.grantClientShare":
			return run(shares.client.create, { ...input, workspaceId });
		case "sharing.revokeClientShare": {
			const { share } = await clientShareInChat(call);
			return run(shares.revoke, { shareId: share.id });
		}
	}
	const { target } = await sharedThing(call);
	const person = input.person;
	if (name === "sharing.removePerson")
		return run(shares.people.remove, { ...target, person });
	if (name === "sharing.addPerson") {
		const added = await run(shares.people.add, {
			...target,
			person,
			fileRole: input.level,
			note: input.note,
		});
		if (added.status !== "added") return added;
		const { invitee, url, status } = added;
		return {
			status,
			name: invitee.name,
			email: invitee.email,
			level: invitee.fileRole,
			url,
		};
	}
	const { items } = (await run(shares.list, {
		resourceType: target.resourceType,
		resourceId: target.resourceId,
	})) as { items: OsShareLink[] };
	const now = Date.now();
	const links = items.filter(
		(link) =>
			link.folderPath ===
				("folderPath" in target ? target.folderPath : undefined) &&
			!link.revokedAt &&
			!link.disabledAt &&
			!link.stoppedByPrivateWorkspace &&
			(!link.expiresAt || Date.parse(link.expiresAt) > now),
	);
	const people = await Promise.all(
		links
			.filter(({ access }) => access === "invited")
			.map(({ id }) => run(shares.invitees.list, { shareId: id })),
	);
	// Opens of a link for the organization or anyone. Only the people who may
	// change who it reaches can read them; others get the links without.
	const withOpens = await Promise.all(
		links.map(async ({ id, url, access }) => {
			if (access === "invited") return { url, access };
			try {
				const { openHistory } = (await run(shares.invitees.list, {
					shareId: id,
				})) as { openHistory?: unknown };
				return { url, access, opens: openHistory };
			} catch (error) {
				if (
					error instanceof ORPCError &&
					(error.code === "FORBIDDEN" || error.code === "NOT_FOUND")
				)
					return { url, access };
				throw error;
			}
		}),
	);
	return {
		people: people
			.flatMap(({ items: rows }) => rows as OsShareInvitee[])
			.map(({ name: known, email, fileRole }) => ({
				name: known,
				email,
				level: fileRole,
			})),
		links: withOpens,
	};
}

async function clientShareInChat({ input, run, workspaceId }: ActionCall) {
	const shareId = z.uuid().parse(input.shareId);
	const { osSharesContractRouter } = await import("../rpc/routers/os-shares");
	const { shares } = (await run(osSharesContractRouter.shares.client.list, {
		workspaceId,
	})) as {
		shares: Array<{
			share: OsShareLink;
			plan: { title: string; recipientEmail: string };
		}>;
	};
	const row = shares.find(
		({ share }) => share.id === shareId && !share.revokedAt,
	);
	if (!row)
		throw createError(
			ErrorCodes.NOT_FOUND,
			"Client share not found in this workspace",
		);
	return row;
}

function runAction(name: WorkspaceChatActionName, request: ActionCall) {
	if (name.startsWith("apps.")) return appAction(name, request);
	if (name.startsWith("blueprints.")) return blueprintAction(name, request);
	if (name.startsWith("outputs.")) return outputCommentAction(name, request);
	if (name.startsWith("sharing.")) return sharingAction(name, request);
	return websiteAction(name, request);
}

/**
 * Names what an action would change, read from the product with the sender's
 * access. The approval card shows this beside the ids the agent sent.
 */
async function describeAction(
	name: WorkspaceChatActionName,
	request: ActionCall,
): Promise<string | null> {
	const { context, input, workspaceId, run } = request;
	if (name === "sites.publishPage") {
		const { workspaceWebsitePage } = await import("./workspace-website-page");
		return String(
			await workspaceWebsitePage(
				request.context,
				{ action: name, input },
				true,
			),
		);
	}
	if (name.startsWith("sharing.")) {
		if (name === "sharing.grantClientShare") {
			const { plan } = OsClientShareReviewSchema.parse(input.review);
			return `Share ${plan.title} with ${plan.recipientEmail}: ${plan.files.map(({ title }) => title).join(", ")}`;
		}
		if (name === "sharing.revokeClientShare") {
			const { plan } = await clientShareInChat(request);
			return `Revoke ${plan.recipientEmail}’s access to ${plan.title}`;
		}
		const { title, isPrivate } = await sharedThing(request);
		if (name === "sharing.addPerson") {
			const person = z.string().trim().min(1).max(320).parse(input.person);
			const { requireAudience } =
				await import("../rpc/routers/share-link-guards");
			await requireAudience(context, isPrivate, async () => workspaceId);
			const { findShareRecipient } =
				await import("../rpc/routers/share-people");
			await findShareRecipient(context, person);
			return `${title}: share with ${person}`;
		}
		return `${title}: remove ${String(input.person)}`;
	}
	if (name.startsWith("apps.") && typeof input.appId === "string") {
		const { osWorkspacesContractRouter } =
			await import("../rpc/routers/os-workspaces");
		const { gadget } = await run(osWorkspacesContractRouter.gadgets.get, {
			workspaceId,
			gadgetId: input.appId,
		});
		if (name !== "apps.setTrigger") return gadget.name;
		return `${gadget.name}: turn ${input.enabled ? "on" : "off"} "${String(input.triggerId)}"`;
	}
	if (name === "apps.addTemplate") {
		const { describeAppTemplate } = await import("./workspace-app-template");
		const { app } = await describeAppTemplate(context, {
			blueprintId: input.blueprintId,
			from: input.from,
		});
		return `Add ${app.name} to this workspace`;
	}
	if (typeof input.blueprintId === "string") {
		const { blueprintRouter } =
			await import("../rpc/routers/os-workspace-blueprint-router");
		const { blueprint } = await run(
			name === "blueprints.installFromGallery" || input.from === "gallery"
				? blueprintRouter.galleryPage
				: blueprintRouter.get,
			{ blueprintId: input.blueprintId },
		);
		if (name === "blueprints.installFromGallery") {
			// Gallery pages expose resource labels, not the publisher's slot IDs.
			// The install procedure still validates each selection and its access.
			const required: { label: string }[] = blueprint.needs.resources;
			const supplied = Array.isArray(input.resourceBindings)
				? input.resourceBindings.length
				: 0;
			if (supplied < required.length) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Choose the required resources before installing this template. It needs ${required.map(({ label }) => label).join(", ")}.`,
				);
			}
		}
		if (name === "blueprints.setVisibility" && blueprint.status !== "published")
			throw createError(
				ErrorCodes.CONFLICT,
				"Only published templates can change gallery visibility. New drafts are private to the organization.",
			);
		return name === "blueprints.setVisibility"
			? `${blueprint.name}: ${input.visibility === "catalog" ? "list for every organization" : "remove from the gallery"}`
			: blueprint.name;
	}
	if (typeof input.changeId === "string") {
		const { change } = (await websiteAction("sites.docsChange", {
			...request,
			input: { changeId: input.changeId },
		})) as { change: { path: string; message: string } };
		return `${change.path}: ${change.message}`;
	}
	if (typeof input.siteId === "string") {
		const site = await ownSite(request, input.siteId);
		return site ? `${site.name} (${site.url})` : null;
	}
	if (typeof input.sourceId === "string") {
		const sources = (await websiteAction("sites.contentSources", {
			...request,
			input: { appId: input.appId },
		})) as Array<{ id: string; sourceUrl: string }>;
		return sources.find((row) => row.id === input.sourceId)?.sourceUrl ?? null;
	}
	return null;
}

/**
 * Takes one named action as the person who sent the chat message. The product
 * procedure still decides whether that person may do it; an API key, a guest
 * and a removed member never get this far.
 */
export async function workspaceChatAction(
	env: CloudflareEnv,
	raw: unknown,
): Promise<WorkspaceChatActionResult> {
	const { phase, action, input, tediId, ...sender } =
		WorkspaceChatActionRequestSchema.parse(raw);
	const { context } = await workspaceSenderContext(
		env,
		sender,
		"workspace-chat-action",
	);
	context.workspaceAgentTediId = tediId;
	const request: ActionCall = {
		context,
		workspaceId: sender.workspaceId,
		input,
		run: (procedure, args) => call(procedure, args, { context }),
	};
	try {
		return {
			status: "ok",
			value:
				phase === "describe"
					? await describeAction(action, request)
					: await runAction(action, request),
		};
	} catch (error) {
		const message = refusal(error);
		if (message === null) throw error;
		return { status: "refused", message };
	}
}
