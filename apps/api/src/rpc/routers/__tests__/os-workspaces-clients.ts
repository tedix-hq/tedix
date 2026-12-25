import { createRouterClient } from "@orpc/server";
import { workspaceTestRequest } from "../../../../test/workspace-test-core";
import type { BaseContext } from "../../orpc";
import { bindTestContexts } from "../../test-context";
import { osWorkspacesContractRouter } from "../os-workspaces";
import { createEnv } from "./os-workspaces-env";

const contexts = bindTestContexts({
	url: "https://api.tedix.test/rpc/os-workspaces",
	user: {
		permissions: ["os:read", "os:author", "os:run", "os:publish", "os:admin"],
	},
	apiKey: { scopes: ["apps:read", "apps:write"] },
});

type Env = Awaited<ReturnType<typeof createEnv>>;
export function userContext(
	options: Parameters<typeof contexts.userContext>[0] & { env: Env },
) {
	return contexts.userContext({ ...options, db: options.env.db });
}
export function apiKeyContext(
	options: Parameters<typeof contexts.apiKeyContext>[0] & { env: Env },
) {
	return contexts.apiKeyContext({ ...options, db: options.env.db });
}
export function workspaceClient({ context }: { context: BaseContext }) {
	return createRouterClient(osWorkspacesContractRouter, {
		context,
		interceptors: [workspaceTestRequest],
	});
}

const homeWorkspaces = new WeakMap<CloudflareEnv, Promise<string>>();

/**
 * Every document is stored by a workspace. Tests about the document itself
 * file it in this org-1 workspace, created once per environment.
 */
export function homeWorkspaceId(env: Env): Promise<string> {
	let home = homeWorkspaces.get(env);
	if (!home) {
		home = workspaceClient({
			context: userContext({ env, organizationId: "org-1" }),
		})
			.workspaces.create({ name: "Document home" })
			.then(({ workspace }) => workspace.id);
		homeWorkspaces.set(env, home);
	}
	return home;
}

export async function clients() {
	const env = await createEnv();
	return {
		env,
		outputDb: env.outputStore.tenant,
		org1: workspaceClient({
			context: userContext({ env, organizationId: "org-1" }),
		}),
		org2: workspaceClient({
			context: userContext({ env, organizationId: "org-2" }),
		}),
		machine: workspaceClient({
			context: apiKeyContext({ env, organizationId: "org-1" }),
		}),
		machineAgent: workspaceClient({
			context: {
				...apiKeyContext({ env, organizationId: "org-1" }),
				externalAgentSessionId: "codex:session-1",
				externalAgentPrincipalId: "external-agent-1",
			},
		}),
	};
}
