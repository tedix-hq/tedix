import { WorkspacePageRequestSchema } from "@tedix/api-contract/schemas/workspace-website-page";
import { cmsSiteHeaders } from "@tedix/worker-kit/request-auth";
import { z } from "zod";
import { getToolByAppAndToolId } from "@tedix/db/queries/tools/app-tools";
import { getAppByIdForOrganization } from "@tedix/db/queries/app-records";
import { getPlatformCmsApp, requireCmsSite } from "../rpc/routers/sites-shared";
import { createError, ErrorCodes, type BaseContext } from "../rpc/orpc";

type PageRequest = z.infer<typeof WorkspacePageRequestSchema>;

/** An approval card is not a website Work authorization. Keep configured sites on their existing path. */
async function pageSite(context: BaseContext, siteId: string) {
	const site = await requireCmsSite(context, siteId);
	const [source, author] = await Promise.all([
		getPlatformCmsApp(context.db),
		site.authoringAppId &&
			getAppByIdForOrganization(
				context.db,
				site.authoringAppId,
				site.organizationId,
			),
	]);
	const publisher =
		source &&
		(await getToolByAppAndToolId(context.db, source.id, "content_publish"));
	if (!author || !publisher?.enabled)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The site's CMS authoring tools are unavailable",
		);
	const policy = z
		.object({
			routes: z.array(z.string()).optional(),
			connectionLabels: z.array(z.string()).optional(),
		})
		.optional()
		.parse(publisher.config?.ownedChannelPublish);
	if (
		policy?.connectionLabels?.includes(site.slug) ||
		policy?.routes?.some(
			(route) =>
				route.startsWith(`${author.slug}:`) ||
				route.endsWith(
					`:cms_${site.slug.replaceAll("-", "_")}__content_publish`,
				),
		)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"This website requires owner-authorized Work",
		);
	return site;
}

const responseSchema = z.object({
	success: z.literal(true),
	data: z.record(z.string(), z.unknown()),
});
const refusalSchema = z.object({
	error: z.union([z.string(), z.object({ message: z.string() })]),
});
const pageRevision = z.object({
	item: z.object({
		id: z.string(),
		slug: z.string().nullish(),
		status: z.string(),
		liveRevisionId: z.string().nullish(),
		scheduledAt: z.string().nullish(),
	}),
	_rev: z.string(),
});

export async function workspaceWebsitePage(
	context: BaseContext,
	raw: unknown,
	describe = false,
) {
	const request = WorkspacePageRequestSchema.parse(raw);
	const site = await pageSite(context, request.input.siteId);
	const userId = context.user?.sub;
	if (!userId || !context.workspaceAgentTurnId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A message from a workspace member is required",
		);
	const { CMS, PLATFORM_SERVICE_TOKEN } = context.env;
	async function send(page: PageRequest) {
		const response = await CMS.fetch(
			`https://cms.internal/api/internal/deployments/${encodeURIComponent(site.slug)}/workspace-page`,
			{
				method: "POST",
				headers: {
					...cmsSiteHeaders(site.slug),
					Authorization: `Bearer ${PLATFORM_SERVICE_TOKEN}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					organizationId: site.organizationId,
					userId,
					request: page,
				}),
			},
		);
		if (!response.ok) {
			if ([400, 401, 403, 404, 409, 422, 423].includes(response.status)) {
				const body = refusalSchema.safeParse(await response.json());
				const error = body.success
					? body.data.error
					: "CMS refused the page operation";
				throw createError(
					ErrorCodes.BAD_REQUEST,
					typeof error === "string" ? error : error.message,
				);
			}
			throw new Error(
				`Website page operation returned HTTP ${response.status}`,
			);
		}
		// A malformed success after a write is an unknown outcome, not a refusal.
		const result = responseSchema.safeParse(await response.json());
		if (!result.success)
			throw new Error("The CMS returned an unexpected page result");
		return result.data.data;
	}
	if (
		request.action === "sites.editPageDraft" ||
		request.action === "sites.publishPage"
	) {
		const { siteId, id, _rev } = request.input;
		const current = pageRevision.safeParse(
			await send({ action: "sites.pageDraft", input: { siteId, id } }),
		);
		if (
			!current.success ||
			current.data.item.id !== id ||
			current.data._rev !== _rev
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"Read the current draft and use its page id and revision",
			);
		if (describe) return `${site.name}: ${current.data.item.slug ?? id}`;
		// Collections without revisions write through on live entries. Only edit an
		// unpublished draft; the native update checks the same revision at write time.
		const { item } = current.data;
		if (
			request.action === "sites.editPageDraft" &&
			(item.status !== "draft" || item.liveRevisionId || item.scheduledAt)
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"Only unpublished page drafts can be edited from chat",
			);
	}
	return send(request);
}
