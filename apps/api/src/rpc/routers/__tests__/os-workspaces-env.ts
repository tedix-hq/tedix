/**
 * Shared D1 fixture and router clients for the os-workspaces router suites.
 * The vi.mock blocks stay in each test file because vitest hoists them per file.
 */
import {
	osWorkspaceCollaborators,
	osWorkspaceAccessEdges,
	osWorkspaceShareLinks,
	osWorkspaceShareKeys,
} from "@tedix/db/schema/os-collaborators";
import { connectionInstances } from "@tedix/db/schema";
import { externalAgentPrincipals } from "@tedix/db/schema/external-agent-identity";
import {
	kernelConversations,
	kernelConversationGrants,
} from "@tedix/db/schema/kernel-conversations";
import { kernelRuntimeRuns } from "@tedix/db/schema/kernel-runtime-runs";
/**
 * Tedix OS workspace-domain router: tenant binding, creator accountability,
 * revision optimistic concurrency surfacing, and the blueprint publish gate —
 * exercised end to end against a real D1 facade (`createD1Facade` rejects the
 * two Drizzle idioms that break on production D1).
 */

import { organizationMembers } from "@tedix/db/schema/organization-members";
import { DatabaseSync } from "node:sqlite";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { createRouterClient } from "@orpc/server";
import {
	auditDeliveryOutbox,
	auditEvents,
} from "@tedix/db/schema/audit-events";
import { providerInstallations } from "@tedix/db/schema/provider-installations";
import { projects } from "@tedix/db/schema/projects";
import {
	osReviewBatches,
	osShareLinks,
	osShareSessions,
	osShareSkillReadGrants,
} from "@tedix/db/schema/os-shares";
import {
	skillRunArtifacts,
	skillRuns,
	skillWorkflowSources,
} from "@tedix/db/schema/cognitive";
import {
	osBlueprintRevisions,
	osBlueprints,
} from "@tedix/db/schema/os-blueprints";
import { osCollaborationProposals } from "@tedix/db/schema/os-collaboration-proposals";
import {
	osGadgetCode,
	osGadgetCodeBlobs,
	osGadgetRevisions,
	osGadgets,
} from "@tedix/db/schema/os-gadgets";
import { osGadgetExecutions } from "@tedix/db/schema/os-gadget-executions";
import {
	osWorkspaceProjects,
	osWorkspaceResources,
	osWorkspaces,
	osWorkspaceSummaries,
} from "@tedix/db/schema/os-workspaces";
import {
	osOutputRevisions,
	osOutputs,
} from "@tedix/db/tenant-store/outputs-schema";
import { userConfigs } from "@tedix/db/schema/user-configs";
import {
	workspaceActivity,
	workspaceFeedCursors,
	workspaceFeedLedger,
	workspaceOutputIndex,
} from "@tedix/db/schema/workspace-feed";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
// The same digest the export path records, so a lineage assertion compares
// against the real producer rather than a hand-copied constant.
import { bindTestContexts } from "../../test-context";
import { osWorkspacesContractRouter } from "../os-workspaces";
import { validateAppSourceFixture } from "../../../../test/app-source-validation-fixture";
import { workspaceOutputFixture } from "../../../../test/workspace-output-fixture";

const outputStores = new WeakMap<
	CloudflareEnv,
	ReturnType<typeof workspaceOutputFixture>
>();

export function createEnv(
	extraTables: SQLiteTable[] = [],
	configure?: (
		sqlite: DatabaseSync,
	) => ReturnType<typeof workspaceOutputFixture>,
): CloudflareEnv {
	const sqlite = new DatabaseSync(":memory:");
	// The router binds the caller's organization into every predicate, so the
	// fixture keeps FKs off. The gallery join reads organizations.id/name only;
	// a minimal hand-made parent table (with display names) covers it.
	sqlite.exec("PRAGMA foreign_keys = OFF;");
	sqlite.exec(
		schemaDdl(
			connectionInstances,
			providerInstallations,
			projects,
			osReviewBatches,
			osShareSkillReadGrants,
			organizationMembers,
			externalAgentPrincipals,
			osWorkspaceCollaborators,
			osWorkspaceAccessEdges,
			osWorkspaceShareLinks,
			osWorkspaceShareKeys,
			kernelRuntimeRuns,
			kernelConversations,
			kernelConversationGrants,
			osWorkspaces,
			osWorkspaceSummaries,
			osWorkspaceProjects,
			osGadgets,
			osGadgetRevisions,
			osGadgetCode,
			osGadgetCodeBlobs,
			osGadgetExecutions,
			osBlueprints,
			osBlueprintRevisions,
			osOutputs,
			osOutputRevisions,
			osWorkspaceResources,
			osCollaborationProposals,
			osShareLinks,
			osShareSessions,
			skillRuns,
			skillWorkflowSources,
			skillRunArtifacts,
			userConfigs,
			auditEvents,
			auditDeliveryOutbox,
			workspaceFeedLedger,
			workspaceFeedCursors,
			workspaceActivity,
			workspaceOutputIndex,
			...extraTables,
		),
	);
	sqlite.exec(`
		INSERT INTO connection_instances (id,owner_user_id,provider_id,label,token_ids,token_sub,created_at,updated_at) VALUES ('00000000-0000-4000-8000-000000000003','user-1','google-drive','Personal','["grant"]','subject','2026-01-01','2026-01-01'), ('00000000-0000-4000-8000-000000000004','user-1','github','Personal','["grant"]','subject','2026-01-01','2026-01-01');
		CREATE TABLE organizations (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, slug TEXT DEFAULT 'example', type TEXT DEFAULT 'organization', descope_tenant_id TEXT, logo_url TEXT, metadata TEXT);
		INSERT INTO organizations (id, name)
			VALUES ('org-1', 'First Org'), ('org-2', 'Second Org');
		INSERT INTO organization_members (id, organization_id, descope_user_id, email, name, role, status) VALUES ('member-1', 'org-1', 'user-1', 'member@example.test', 'Member', 'member', 'active');
	`);
	const outputStore =
		configure?.(sqlite) ??
		workspaceOutputFixture(sqlite, { coreSchemaExists: true });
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
		DB: createD1Facade(sqlite),
		WORKSPACE_RUNTIME: outputStore.runtime,
	} as unknown as CloudflareEnv;
	outputStores.set(env, outputStore);
	return env;
}

export const { userContext, apiKeyContext } = bindTestContexts({
	url: "https://api.tedix.test/rpc/os-workspaces",
	user: { permissions: ["settings:manage"] },
	apiKey: { scopes: ["apps:read", "apps:write"] },
});

const homeWorkspaces = new WeakMap<CloudflareEnv, Promise<string>>();

/**
 * Every document is stored by a workspace. Tests about the document itself
 * file it in this org-1 workspace, created once per environment.
 */
export function homeWorkspaceId(env: CloudflareEnv): Promise<string> {
	let home = homeWorkspaces.get(env);
	if (!home) {
		home = createRouterClient(osWorkspacesContractRouter, {
			context: userContext({ env, organizationId: "org-1" }),
		})
			.workspaces.create({ name: "Document home" })
			.then(({ workspace }) => workspace.id);
		homeWorkspaces.set(env, home);
	}
	return home;
}

export function clients() {
	const env = createEnv();
	return {
		/** The shared D1 facade, so a test can assert on the ROW, not just the wire. */
		env,
		outputDb: outputStores.get(env)!.tenant,
		org1: createRouterClient(osWorkspacesContractRouter, {
			context: userContext({ env, organizationId: "org-1" }),
		}),
		org2: createRouterClient(osWorkspacesContractRouter, {
			context: userContext({ env, organizationId: "org-2" }),
		}),
		machine: createRouterClient(osWorkspacesContractRouter, {
			context: apiKeyContext({ env, organizationId: "org-1" }),
		}),
		machineAgent: createRouterClient(osWorkspacesContractRouter, {
			context: {
				...apiKeyContext({ env, organizationId: "org-1" }),
				externalAgentSessionId: "codex:session-1",
				externalAgentPrincipalId: "external-agent-1",
			},
		}),
	};
}
