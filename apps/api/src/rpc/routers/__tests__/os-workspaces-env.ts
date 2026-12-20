import { validateAppSourceFixture } from "../../../../test/app-source-validation-fixture";
import { workspaceOutputFixture } from "../../../../test/workspace-output-fixture";
import { createWorkspaceTestCore } from "../../../../test/workspace-test-core";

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
