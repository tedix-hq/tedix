import { marketingResponse } from "./marketing";
import { isMarketingHost } from "./marketing-legacy-routing";
import { WorkerEntrypoint } from "cloudflare:workers";
import { withCmsCoreStore } from "./core-store";
import type { Env } from "./env";
import { withSharedCmsRestorePermit } from "./tenant-restore-fence";
import {
	cmsEditorProposalFetchRequest,
	descopeJwksFetchRequest,
	isConfiguredDescopeJwksRequest,
	tenantEgressDecision,
} from "./tenant-egress-policy";

export interface CmsOutboundProxyProps {
	siteId: string;
	slug: string;
	restoreEpoch: number;
}

function logEgress(
	request: Request,
	decision: ReturnType<typeof tenantEgressDecision>,
	slug: string,
): void {
	console.log(
		JSON.stringify({
			event: "cms.tenant_egress",
			decision: decision.decision,
			host: decision.host,
			method: request.method,
			reason: decision.reason,
			slug,
		}),
	);
}

/**
 * Observable, SSRF-guarded global outbound service for CMS tenant isolates.
 * Tenant requests remain open to public HTTPS destinations, while private and
 * Tedix-internal targets fail before the parent Worker performs any fetch.
 */
export class CmsOutboundProxy extends WorkerEntrypoint<
	Env,
	CmsOutboundProxyProps
> {
	async fetch(request: Request): Promise<Response> {
		return withSharedCmsRestorePermit(this.env, this.ctx.props, () =>
			this.fetchPermitted(request),
		);
	}

	private async fetchPermitted(request: Request): Promise<Response> {
		if (
			this.ctx.props.slug === this.env.MARKETING_SITE_SLUG &&
			isMarketingHost(new URL(request.url).hostname, this.env)
		) {
			// The permit coordinator invokes this callback over RPC, outside
			// the outbound fetch entrypoint's async context.
			const response = await withCmsCoreStore(
				this.env,
				() => marketingResponse(request, this.env),
				(promise) => this.ctx.waitUntil(promise),
			);
			if (response) return response;
		}
		if (
			isConfiguredDescopeJwksRequest(request, {
				baseUrl: this.env.DESCOPE_BASE_URL,
				projectId: this.env.DESCOPE_PROJECT_ID,
			})
		) {
			logEgress(
				request,
				{ decision: "allow", host: "auth.tedix.dev", reason: null },
				this.ctx.props.slug,
			);
			// The tenant supplies only the URL. Its cookies, credentials, and custom
			// headers cannot ride the parent fetch to the identity provider.
			return fetch(descopeJwksFetchRequest(request));
		}
		const proposalRequest = await cmsEditorProposalFetchRequest(
			request,
			this.ctx.props.siteId,
		);
		if (proposalRequest) {
			logEgress(
				request,
				{ decision: "allow", host: "api.tedix.dev", reason: null },
				this.ctx.props.slug,
			);
			return fetch(proposalRequest);
		}
		const decision = tenantEgressDecision(request.url);
		if (decision.decision === "deny") {
			logEgress(request, decision, this.ctx.props.slug);
			return Response.json(
				{
					ok: false,
					code: "tenant_egress_blocked",
					reason: decision.reason,
				},
				{ status: 403 },
			);
		}

		logEgress(request, decision, this.ctx.props.slug);

		// Do not let an upstream redirect escape the URL-level policy. Returning
		// the 3xx lets tenant code deliberately issue a second, separately
		// validated request when it chooses to follow the Location header.
		return fetch(new Request(request, { redirect: "manual" }));
	}
}
