import { isPlatformPrincipal } from "@tedix/auth/types";
import {
	getAppBySlugForOrg,
	getAppByUniqueSlug,
	getAppsByOrganization,
} from "@tedix/db/queries/apps";
import {
	getTediById,
	getTediByIdForOrganization,
} from "@tedix/db/queries/tedi-reads";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import {
	type AuthTokenLookup,
	type AuthTokenResolution,
	type ProbeTedi,
	resolveAuthToken,
} from "./mcp-health-token-lookup";

function isServiceOrPlatformPrincipal(context: BaseContext): boolean {
	return context.authType === "service-binding" || isPlatformPrincipal(context);
}

export function assertCanProbeApp(
	context: BaseContext,
	app: unknown,
	appOrganizationId: string | null,
): void {
	if (!app) {
		throw createError(ErrorCodes.NOT_FOUND, "App not found");
	}
	if (isServiceOrPlatformPrincipal(context)) return;
	if (!context.organizationId) {
		throw createError(ErrorCodes.FORBIDDEN, "Organization context required");
	}
	if (appOrganizationId !== context.organizationId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"App does not belong to caller organization",
		);
	}
}

export async function resolveHealthProbeApp(
	context: BaseContext,
	appSlug: string,
	lookup: {
		global: typeof getAppByUniqueSlug;
		forOrganization: typeof getAppBySlugForOrg;
		listForOrganization: typeof getAppsByOrganization;
	} = {
		global: getAppByUniqueSlug,
		forOrganization: getAppBySlugForOrg,
		listForOrganization: getAppsByOrganization,
	},
) {
	if (isServiceOrPlatformPrincipal(context)) {
		return lookup.global(context.db, appSlug);
	}
	if (!context.organizationId) {
		throw createError(ErrorCodes.FORBIDDEN, "Organization context required");
	}
	// Slugs are unique only inside an organization. A bare lookup can resolve a
	// same-slug app owned by another tenant and then reject a legitimate installed
	// app, or — if this guard ever changed — probe the wrong tenant's configuration.
	const direct = await lookup.forOrganization(
		context.db,
		appSlug,
		context.organizationId,
	);
	if (direct) return direct;

	// Connection references name the platform source app (for example `initech`),
	// while catalog installation materializes a tenant proxy with its own slug
	// (for example `initech-acme`). Probe that tenant-owned proxy: it is the
	// service the organization actually installed and the endpoint that exposes
	// the inherited tool inventory.
	const sourceSlug = appSlug.trim().toLowerCase();
	const proxies = (
		await lookup.listForOrganization(context.db, context.organizationId)
	)
		.filter((candidate) => {
			const metadata = candidate.metadata as Record<string, unknown> | null;
			const mcpConfig = metadata?.mcpConfig as
				| Record<string, unknown>
				| undefined;
			const aggregateApps = mcpConfig?.aggregateApps;
			return (
				Array.isArray(aggregateApps) &&
				aggregateApps.some(
					(entry) =>
						entry !== null &&
						typeof entry === "object" &&
						typeof (entry as { slug?: unknown }).slug === "string" &&
						(entry as { slug: string }).slug.trim().toLowerCase() ===
							sourceSlug,
				)
			);
		})
		.sort((left, right) => left.slug.localeCompare(right.slug));
	return proxies[0] ?? null;
}

function buildServiceMcpHeaders(
	context: BaseContext,
	options: { organizationId?: string | null; tediId?: string | null },
): Record<string, string> {
	const serviceToken = (
		context.env as CloudflareEnv & {
			PLATFORM_SERVICE_TOKEN?: string;
		}
	).PLATFORM_SERVICE_TOKEN;

	return {
		"X-Service-Binding": "true",
		...(serviceToken ? { Authorization: `Bearer ${serviceToken}` } : {}),
		...(options.organizationId
			? { "X-Tedix-Org-Id": options.organizationId }
			: {}),
		...(options.tediId ? { "X-Tedix-Tedi-Id": options.tediId } : {}),
	};
}

interface ProbeTediLookup {
	global: typeof getTediById;
	forOrganization: typeof getTediByIdForOrganization;
}

/**
 * A member may name only a tedi of their own organization: its id selects the
 * credentials (and the service header identity) the probe runs with.
 */
async function resolveProbeTedi(
	context: BaseContext,
	tediId: string,
	lookup: ProbeTediLookup = {
		global: getTediById,
		forOrganization: getTediByIdForOrganization,
	},
): Promise<ProbeTedi | undefined> {
	if (isServiceOrPlatformPrincipal(context)) {
		return lookup.global(context.db, tediId);
	}
	if (!context.organizationId) {
		throw createError(ErrorCodes.FORBIDDEN, "Organization context required");
	}
	const tedi = await lookup.forOrganization(
		context.db,
		tediId,
		context.organizationId,
	);
	if (!tedi) throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
	return tedi;
}

export async function resolveProbeAuth(
	context: BaseContext,
	request: {
		authStrategy: "auto" | "service" | "connection" | "none";
		connectionId?: string;
		tediId?: string;
		scope?: "tenant" | "user";
	},
	app: { organizationId?: string | null; metadata: unknown } | null,
	lookup?: { tedi?: ProbeTediLookup; tokens?: AuthTokenLookup },
): Promise<{
	authHeaders?: Record<string, string>;
	credential?: AuthTokenResolution;
}> {
	const { authStrategy, connectionId, tediId, scope } = request;
	if (authStrategy === "none") return {};
	const tedi = tediId
		? await resolveProbeTedi(context, tediId, lookup?.tedi)
		: undefined;
	const serviceHeaders = () =>
		buildServiceMcpHeaders(context, {
			organizationId: app?.organizationId,
			tediId,
		});
	const connectionCredential = (id: string) =>
		resolveAuthToken(context, tedi, id, scope ?? "tenant", lookup?.tokens);

	if (authStrategy === "service") return { authHeaders: serviceHeaders() };
	if (authStrategy === "connection" && connectionId && tediId) {
		return { credential: await connectionCredential(connectionId) };
	}
	if (authStrategy === "auto") {
		if (isProtectedMcpApp(app)) return { authHeaders: serviceHeaders() };
		if (connectionId && tediId) {
			return { credential: await connectionCredential(connectionId) };
		}
	}
	return {};
}

function isProtectedMcpApp(app: { metadata: unknown } | null): boolean {
	const metadata =
		app?.metadata && typeof app.metadata === "object"
			? (app.metadata as Record<string, unknown>)
			: null;
	const mcpConfig =
		metadata?.mcpConfig && typeof metadata.mcpConfig === "object"
			? (metadata.mcpConfig as Record<string, unknown>)
			: null;
	const authMode = mcpConfig?.authMode ?? "authenticated";
	return authMode === "authenticated" || authMode === "proxy-target";
}

export function isCodeModeApp(app: { metadata: unknown } | null): boolean {
	const metadata =
		app?.metadata && typeof app.metadata === "object"
			? (app.metadata as Record<string, unknown>)
			: null;
	const mcpConfig =
		metadata?.mcpConfig && typeof metadata.mcpConfig === "object"
			? (metadata.mcpConfig as Record<string, unknown>)
			: null;
	return mcpConfig?.codeMode === true;
}
