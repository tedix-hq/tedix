import { createRouterClient } from "@orpc/server";
import type { BaseContext } from "../../orpc";
import { bindTestContexts } from "../../test-context";
import { osWorkspacesContractRouter } from "../os-workspaces";
import { validateAppSourceFixture } from "../../../../test/app-source-validation-fixture";
import {
	createWorkspaceTestCore,
	workspaceOutputFixture,
	workspaceTestRequest,
} from "../../../../test/workspace-output-fixture";

export async function createEnv(options: { uninitialized?: boolean } = {}) {
	const { db, engine, url } = await createWorkspaceTestCore();
	await engine.exec(`
		INSERT INTO connection_instances (id,owner_user_id,provider_id,label,token_ids,token_sub,created_at,updated_at) VALUES ('00000000-0000-4000-8000-000000000003','user-1','google-drive','Personal','["grant"]','subject','2026-01-01','2026-01-01'), ('00000000-0000-4000-8000-000000000004','user-1','github','Personal','["grant"]','subject','2026-01-01','2026-01-01');
		INSERT INTO organizations (id, name, slug)
			VALUES ('org-1', 'First Org','example'), ('org-2', 'Second Org','second');
		INSERT INTO organization_members (id, organization_id, descope_user_id, email, name, role, status) VALUES ('member-1', 'org-1', 'user-1', 'member@example.test', 'Member', 'member', 'active');
	`);
	const outputStore = workspaceOutputFixture(db, options);
	const workspaceFiles = new Map<string, unknown>();
	const env = {
		ENVIRONMENT: "test",
		// Workspace deletion lists and removes files here; a missing binding fails it.
		SKILL_ARTIFACTS: {
			async list({ prefix }: { prefix: string }) {
				return {
					objects: [...workspaceFiles.keys()]
						.filter((key) => key.startsWith(prefix))
						.map((key) => ({ key })),
					truncated: false,
				};
			},
			async delete(keys: string[]) {
				for (const key of keys) workspaceFiles.delete(key);
			},
		},
		API_URL: "https://api.tedix.test",
		SECRETS_MASTER_KEY: "test-gadget-export-secret",
		AZURE_CHAT_DEPLOYMENT: "gpt-5.6-luna",
		TEDIX_BILLING_SETTLEMENT_MODE: "external",
		TEDI_SERVICE: {
			fetch: async (request: Request) =>
				new URL(request.url).pathname === "/__internal/workspace-app/validate"
					? validateAppSourceFixture(request)
					: Response.json({ closed: true }),
		},
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
		db,
		engine,
		outputStore,
		WORKSPACE_RUNTIME: outputStore.runtime,
	} as unknown as CloudflareEnv & {
		db: typeof db;
		engine: typeof engine;
		outputStore: typeof outputStore;
	};
	return env;
}

const contexts = bindTestContexts({
	url: "https://api.tedix.test/rpc/os-workspaces",
	user: { permissions: ["settings:manage"] },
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
