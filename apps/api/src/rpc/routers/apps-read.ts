import { catalogSignInById } from "@tedix/db/queries/catalog/get-app";
import { catalogMcpIsSignInFree } from "@tedix/api-contract/schemas/mcp-health";
import { implement } from "@orpc/server";
import { appsContract } from "@tedix/api-contract/contracts/apps";
import { appToolComposerCommand } from "@tedix/api-contract/schemas/composer-command";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { getAppById, getAppMetadataJson } from "@tedix/db/queries/app-records";
import {
	getAppsByOrganization,
	getInheritedAppLogos,
} from "@tedix/db/queries/apps";
import { listComposerToolsForOrganization } from "@tedix/db/queries/tools/discovery";
import { requireAppForOrg } from "../app-scope";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { openApiToolSourceAppId, toAppDto, toAppListItem } from "./app-dto";
import { normalizeAppMetadata } from "./app-metadata";

const authedAppsOs = implement(appsContract)
	.$context<BaseContext>()
	.use(withAuth);

export const listComposerCommands = authedAppsOs.listComposerCommands
	.use(AUTHZ.appsRead)
	.handler(async ({ context }) => ({
		commands: (
			await listComposerToolsForOrganization(context.db, requireOrgId(context))
		).map(appToolComposerCommand),
	}));

export const listApps = authedAppsOs.list
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { limit = 20, offset = 0, organizationId: targetOrgId } = input || {};

		// Platform-admin principals may pass `organizationId` to list any org's
		// apps (offboarding flows). Scoped callers fall through to their own org.
		const orgId =
			targetOrgId && isPlatformPrincipal(context)
				? targetOrgId
				: requireOrgId(context);

		// The primary: the OS refetches this list right after an app write.
		const apps = await getAppsByOrganization(db, orgId, input?.query);
		const appsById = new Map(apps.map((app) => [app.id, app]));
		const total = apps.length;
		const pagedApps = apps.slice(offset, offset + limit);
		const ids = pagedApps.flatMap((a) =>
			a.sourceAppId && a.catalogAppId ? [a.catalogAppId] : [],
		);
		const [inheritedLogos, signIn] = await Promise.all([
			getInheritedAppLogos(db, pagedApps),
			catalogSignInById(db, ids),
		]);

		return {
			data: pagedApps.map((app) => {
				const cfg = app.metadata?.mcpConfig;
				const members = Array.isArray(cfg?.aggregateApps)
					? cfg.aggregateApps
					: [];
				const link = members[0];
				const noSignIn = Boolean(
					app.sourceAppId &&
					app.catalogAppId &&
					members.length === 1 &&
					link?.appId === app.sourceAppId &&
					!cfg?.connectionProviderId &&
					!cfg?.tenantMcpBinding &&
					!cfg?.tenantMcpEndpointRequired &&
					!cfg?.codeMode &&
					!link.connectionProviderId &&
					catalogMcpIsSignInFree(signIn.get(app.catalogAppId)),
				);
				return {
					...toAppListItem(app, inheritedLogos.get(app.id) ?? null),
					noSignIn,
					openApiToolSourceAppId: app.sourceAppId
						? openApiToolSourceAppId(app, appsById.get(app.sourceAppId))
						: undefined,
				};
			}),
			pagination: {
				limit,
				offset,
				total,
				hasMore: offset + limit < total,
			},
		};
	});

export const getApp = authedAppsOs.get
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId } = input;

		const orgId = requireOrgId(context);
		// Platform-admin principals (User JWT with platform-admin role, or API key
		// with platform:admin scope) can read apps in any org — keeps reads
		// consistent with updateAppProcedure/deleteAppProcedure, which already let
		// a platform principal write any org's app. Scoped callers fall through to
		// the same-org check.
		const app = isPlatformPrincipal(context)
			? ((await getAppById(db, appId)) ??
				(() => {
					throw createError(ErrorCodes.NOT_FOUND, "App not found");
				})())
			: await requireAppForOrg(db, orgId, appId);
		const metadata = normalizeAppMetadata(getAppMetadataJson(app));

		return toAppDto(app, { metadata });
	});
