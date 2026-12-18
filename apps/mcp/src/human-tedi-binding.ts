import { shouldBindHumanToTedi } from "./connect-organization";
import { resolvePrimaryTedi } from "./mcp-request-tedis";
import { createMcpLogger } from "./log";
import type { RequestAuthState } from "./request-auth-stage";
import type { ResolvedApp } from "./resolution-types";

const log = createMcpLogger("mcp.router");

// Bind a human caller to the app organization's primary or fallback tedi when
// enabled. Existing tedi identities and app-configured human principals stay intact.
export async function bindHumanToAppTedi({
	request,
	app,
	env,
	multiOrgSelection,
	logAuthAccessTiming,
}: {
	request: Request;
	app: ResolvedApp["app"];
	env: CloudflareEnv;
	multiOrgSelection: RequestAuthState["multiOrgSelection"];
	logAuthAccessTiming: RequestAuthState["logAuthAccessTiming"];
}): Promise<Request> {
	const appMcpConfig = app.metadata?.mcpConfig as
		| Record<string, unknown>
		| undefined;
	const bindHumanToTedi = shouldBindHumanToTedi(
		appMcpConfig,
		multiOrgSelection,
		{
			// Authentication sets these trusted service-binding headers after
			// stripping untrusted inbound x-tedix-auth-* headers.
			kernel:
				request.headers.get("x-tedix-auth-type") === "service" &&
				request.headers.get("x-tedix-auth-kernel") === "true",
		},
	);
	if (
		bindHumanToTedi &&
		!request.headers.get("x-tedix-auth-tedi-id") &&
		request.headers.get("x-tedix-auth-user-id") &&
		app.organizationId
	) {
		const userId = request.headers.get("x-tedix-auth-user-id")!;
		const resolvedTediId = await resolvePrimaryTedi(
			env,
			userId,
			app.organizationId,
		);
		if (resolvedTediId) {
			const headers = new Headers(request.headers);
			headers.set("x-tedix-auth-tedi-id", resolvedTediId);
			request = new Request(request, { headers, signal: request.signal });
			log.info("Resolved user to tedi", {
				event: "router.user_tedi_resolved",
				userId,
				organizationId: app.organizationId,
				tediId: resolvedTediId,
			});
		} else {
			log.warn("Failed to resolve tedi for user", {
				event: "router.user_tedi_unresolved",
			});
		}
	} else if (
		!bindHumanToTedi &&
		!request.headers.get("x-tedix-auth-tedi-id") &&
		request.headers.get("x-tedix-auth-user-id")
	) {
		log.info("Human principal acts as themselves (bindHumanToTedi=false)", {
			event: "router.human_principal",
			userId: request.headers.get("x-tedix-auth-user-id")!,
			organizationId: app.organizationId,
			appSlug: app.slug,
		});
		logAuthAccessTiming();
	}
	return request;
}
