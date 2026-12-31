import { resolveManagedAssignmentForApp } from "@tedix/auth/app-assignment-policy";
import {
	issueLocalTediToken,
	type LocalTediKeyEnv,
} from "@tedix/auth/local-tedi-token";
import { getAppMetadataJson } from "@tedix/db/queries/app-records";
import { getAppsByOrganization } from "@tedix/db/queries/apps";
import type { Tedi } from "@tedix/db/schema/tedis";
import { resolveTediAihClientScopesForApp } from "../../lib/tedi-aih-scopes";
import { appHasAihMcpResource } from "../../services/tedi-mcp-access";
import type { BaseContext } from "../orpc";

/**
 * MCP servers and credentials for a tedi in a local copy of Tedix.
 *
 * A deployment writes each app's managed assignment to the sign-in provider,
 * registers a machine client with that assignment's scopes, and reads both back
 * here. A local copy has no provider, so the same rules are applied directly
 * and the API signs the result for the local gateway. The gateway and the API
 * then check the tedi's profile and workspaces as they do in a deployment.
 */
async function localAssignments(context: BaseContext, tedi: Tedi) {
	const apps = await getAppsByOrganization(context.db, tedi.organizationId);
	return apps.flatMap((app) => {
		if (!app.slug || !appHasAihMcpResource(app)) return [];
		const assignment = resolveManagedAssignmentForApp(
			{
				id: app.id,
				name: app.name,
				slug: app.slug,
				metadata: getAppMetadataJson(app),
			},
			tedi,
		);
		return assignment ? [{ app, role: assignment.role }] : [];
	});
}

const localHost = (slug: string) => `${slug}.mcp.localhost`;

export async function listLocalTediServers(context: BaseContext, tedi: Tedi) {
	const { port } = new URL(context.env.MCP_URL);
	return (await localAssignments(context, tedi)).map(({ app }) => ({
		serverId: app.slug,
		url: `http://${localHost(app.slug)}${port && `:${port}`}/mcp`,
		name: app.name,
		transport: "streamable-http" as const,
		authRequired: true,
	}));
}

/** Null when the server is not one of this tedi's own organization's. */
export async function issueLocalTediCredential(
	context: BaseContext,
	tedi: Tedi,
	serverUrl: string,
) {
	const { hostname } = new URL(serverUrl);
	const assigned = (await localAssignments(context, tedi)).find(
		({ app }) => localHost(app.slug) === hostname,
	);
	if (!assigned) return null;
	const { app, role } = assigned;
	const { token, expiresAt } = await issueLocalTediToken(
		context.env as LocalTediKeyEnv,
		{
			tediId: tedi.id,
			scopes: resolveTediAihClientScopesForApp({ app, role, tedi }),
			audience: `https://${hostname}/mcp`,
		},
	);
	return {
		headers: { Authorization: `Bearer ${token}` } as Record<string, string>,
		isOperator: role === "operator",
		appSlug: app.slug,
		expiresAt,
	};
}
