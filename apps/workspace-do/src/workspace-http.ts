import { secureEqual } from "@tedix/worker-kit/request-auth";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { LocalDemoChats } from "./local-demo-chats";
import { workspaceStub } from "./workspace-service-stubs";

const LOCAL_SEED_PATH = /^\/local-demo\/workspaces\/([^/]+)\/([^/]+)$/;

/** The local demo launcher's seed call; never served outside development. */
async function seedLocalDemo(
	request: Request,
	env: WorkspaceEnv,
	match: RegExpMatchArray,
): Promise<Response> {
	const token = env.LOCAL_WORKSPACE_SEED_TOKEN?.trim();
	const presented = request.headers
		.get("Authorization")
		?.replace(/^Bearer\s+/i, "")
		.trim();
	if (request.method !== "POST" || !(await secureEqual(presented, token)))
		return new Response("Unauthorized", { status: 401 });
	const scope: WorkspaceScope = {
		organizationId: decodeURIComponent(match[1] ?? ""),
		workspaceId: decodeURIComponent(match[2] ?? ""),
	};
	const { tables, chats } = (await request.json()) as {
		tables: Record<string, Record<string, string | number | null>[]>;
		chats?: LocalDemoChats;
	};
	return Response.json(
		await workspaceStub(env, scope).seedLocalDemo(scope, tables, chats),
	);
}

function workspaceHealth(env: WorkspaceEnv): Response {
	const deployedSha = env.GIT_SHA || "unknown";
	return Response.json(
		{
			status: "ok",
			service: "workspace-do",
			sha: deployedSha,
			deployedSha,
			timestamp: new Date().toISOString(),
		},
		{ headers: { "Cache-Control": "no-store" } },
	);
}

export default {
	async fetch(request: Request, env: WorkspaceEnv): Promise<Response> {
		const url = new URL(request.url);
		const seed = url.pathname.match(LOCAL_SEED_PATH);
		if (seed && env.ENVIRONMENT === "development")
			return seedLocalDemo(request, env, seed);
		if (url.pathname === "/health") return workspaceHealth(env);
		return new Response("Not found", { status: 404 });
	},
} satisfies ExportedHandler<WorkspaceEnv>;

/** WebSocket subscribe and MCP: forwarded with the scope headers set by the caller. */
export function fetchInternalWorkspace(
	request: Request,
	env: WorkspaceEnv,
): Promise<Response> {
	if (request.method === "GET" && new URL(request.url).pathname === "/health")
		return Promise.resolve(workspaceHealth(env));
	const organizationId = request.headers.get("X-Workspace-Org");
	const workspaceId = request.headers.get("X-Workspace-Id");
	if (!organizationId || !workspaceId)
		return Promise.resolve(
			new Response("X-Workspace-Org and X-Workspace-Id are required", {
				status: 400,
			}),
		);
	return workspaceStub(env, { organizationId, workspaceId }).fetch(request);
}
