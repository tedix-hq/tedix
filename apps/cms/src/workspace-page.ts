import { WorkspacePageRequestSchema } from "@tedix/api-contract/schemas/workspace-website-page";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { getCmsSiteByIdForOrganization } from "@tedix/db/queries/cms-sites/records";
import { platformDomains } from "@tedix/worker-kit/platform-hosts";
import { z } from "zod";
import {
	describeCmsHumanAuthDenial,
	resolveCmsEditorialSubject,
} from "./agent/cms-human-auth";
import { buildCmsAuthHeaderCandidates } from "./agent/cms-proxy-auth";
import { CMS_PROXY_CONTENT_SCHEMAS } from "./agent/cms-proxy-content-schemas";
import { CONTENT_REST_ROUTES } from "./agent/cms-proxy-content-rest-routes";
import { executeCmsRestRequest } from "./agent/cms-proxy-rest-request";
import { cmsApiBaseUrl } from "./agent/cms-proxy-runtime";
import type { AppBindings } from "./types";

const envelope = z.strictObject({
	organizationId: z.string().min(1),
	userId: z.string().min(1),
	request: WorkspacePageRequestSchema,
});

/** Only the API supplies the sender. The tenant receives that editor's permissions, never a site key. */
export async function workspacePage(
	env: AppBindings,
	slug: string,
	raw: unknown,
) {
	const parsed = envelope.safeParse(raw);
	if (!parsed.success)
		return Response.json(
			{ error: "Invalid website page request" },
			{ status: 400 },
		);
	const { organizationId, userId, request } = parsed.data;
	const db = coreQueryDb(env);
	const site = await getCmsSiteByIdForOrganization(db, {
		id: request.input.siteId,
		organizationId,
	});
	if (!site || site.slug !== slug || site.status !== "active")
		return Response.json({ error: "CMS site not found" }, { status: 404 });
	const apex = platformDomains(env);
	if (
		[new URL(site.canonicalUrl).hostname, site.customDomain].some(
			(host) => host && apex.includes(host.replace(/^www\./, "")),
		)
	)
		return Response.json(
			{ error: "This website requires owner-authorized Work" },
			{ status: 403 },
		);
	const { identity, denial } = await resolveCmsEditorialSubject(
		db,
		env,
		slug,
		userId,
	);
	if (!identity || identity.siteId !== site.id)
		return Response.json(
			{
				error: denial
					? describeCmsHumanAuthDenial(denial)
					: "Website editorial access denied",
			},
			{ status: 403 },
		);
	if (!env.CMS_DISPATCH || !env.CMS_INTERNAL_AUTH_TOKEN)
		return Response.json(
			{ error: "CMS editorial service unavailable" },
			{ status: 503 },
		);
	const ctx = {
		orgSlug: slug,
		environment: env.ENVIRONMENT,
		humanAuthRequired: true,
		humanIdentity: identity,
		internalAuthToken: env.CMS_INTERNAL_AUTH_TOKEN,
		serviceApiKey: undefined,
		forwardedAuth: undefined,
	};
	const tools = {
		"sites.pages": "content_list",
		"sites.pageDraft": "content_get",
		"sites.editPageDraft": "content_update",
		"sites.previewPageDraft": "content_preview_url",
		"sites.publishPage": "content_publish",
	} as const;
	const route = CONTENT_REST_ROUTES[tools[request.action]]!;
	const args = {
		...request.input,
		collection: "pages",
		...(request.action === "sites.previewPageDraft" && {
			expiresIn: "15m",
			pathPattern: request.input.path,
		}),
	};
	const url = new URL(cmsApiBaseUrl(ctx) + route.path(args));
	url.search = new URLSearchParams(route.query?.(args)).toString();
	const dispatch = env.CMS_DISPATCH;
	// Older tenant bundles don't implement draft-only PATCH. Never send a PUT fallback.
	const editing = request.action === "sites.editPageDraft";
	const result = await executeCmsRestRequest(
		buildCmsAuthHeaderCandidates(ctx),
		(url, init) => dispatch.fetch(url, init),
		editing ? "PATCH" : route.method,
		url.href,
		route.body?.(args),
	);
	if (!result.ok) {
		if (editing && result.status === 405)
			return Response.json(
				{ error: "This website does not support draft-only editing from chat" },
				{ status: 409 },
			);
		return new Response(result.text, {
			status: result.status || 502,
			headers: { "Content-Type": "application/json" },
		});
	}
	if (request.action === "sites.previewPageDraft") {
		const preview =
			CMS_PROXY_CONTENT_SCHEMAS.content_preview_url.output.safeParse(
				result.json,
			);
		if (!preview.success)
			return Response.json(
				{ error: "Invalid CMS preview URL" },
				{ status: 502 },
			);
		const siteUrl = new URL(site.canonicalUrl);
		const target = URL.parse(preview.data.data.url, siteUrl);
		if (
			!target ||
			target.origin !== siteUrl.origin ||
			!target.searchParams.get("_preview")
		)
			return Response.json(
				{ error: "Invalid CMS preview URL" },
				{ status: 502 },
			);
		return Response.json({
			success: true,
			data: { url: target.href, expiresAt: preview.data.data.expiresAt },
		});
	}
	return Response.json(result.json);
}
