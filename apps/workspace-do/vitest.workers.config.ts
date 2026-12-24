import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

// A throwaway checkpoint signing key, made for each test run.
const signingKey = generateKeyPairSync("ed25519")
	.privateKey.export({ type: "pkcs8", format: "der" })
	.toString("base64");

// Isolated from production bindings: every binding here is a local fixture.
export default defineConfig({
	plugins: [
		cloudflareTest({
			main: path.resolve(import.meta.dirname, "test/worker.ts"),
			additionalExports: {
				InternalEntrypoint: "WorkerEntrypoint",
				TurnFacet: "DurableObject",
				WorkspacePiFacet: "DurableObject",
				WorkspaceOutputReadEntrypoint: "WorkerEntrypoint",
			},
			miniflare: {
				compatibilityDate: "2026-05-14",
				compatibilityFlags: ["nodejs_compat"],
				workerLoaders: { LOADER: {} },
				d1Databases: ["DB"],
				r2Buckets: ["R2_BUCKET", "SKILL_ARTIFACTS"],
				bindings: {
					DO_JURISDICTION: "",
					ENVIRONMENT: "test",
					ORGANIZATION_INTERACTION_PILOT: "interaction-pilot",
					ORGANIZATION_DISPATCH_SHADOW: "interaction-pilot,other-organization",
					APPROVAL_TEST_TRIGGERS: JSON.stringify(
						readFileSync(
							path.resolve(
								import.meta.dirname,
								"../../packages/db/drizzle/20260821020828_work_factory_external_session_fences/migration.sql",
							),
							"utf8",
						)
							.split("--> statement-breakpoint")
							.filter((statement) =>
								/CREATE TRIGGER `work_approval_decision_(insert_guard|apply)`/.test(
									statement,
								),
							),
					),
					INTERACTION_TEST_TRIGGERS: JSON.stringify(
						readFileSync(
							path.resolve(
								import.meta.dirname,
								"../../packages/db/drizzle/20261010144722_auto_reply_resolves_question/migration.sql",
							),
							"utf8",
						)
							.split("--> statement-breakpoint")
							.filter((statement) =>
								/CREATE TRIGGER `work_interaction_response_(insert_guard|apply)`/.test(
									statement,
								),
							),
					),
					TEDI_MEMORY_OWNER_PILOT: "fictional-tedi-memory",
					WORKSPACE_PI_DURABLE_PILOT: JSON.stringify([
						"org_test",
						"pilot-scripts",
					]),
					WORKSPACE_CONVERSATION_PILOT: JSON.stringify([
						"org_test",
						"11111111-1111-4111-8111-111111111111",
					]),
					WORKSPACE_SKILL_COLLABORATION_PILOT:
						"org_test/skill-collaboration-pilot",
					CHANGE_RECORD_SIGNING_KEY: signingKey,
				},
				durableObjects: {
					WORKSPACE: { className: "WorkspaceDO", useSQLite: true },
					SANDBOX_RUNNER: {
						className: "WorkspaceSandboxRunner",
						useSQLite: true,
					},
					TEDI_AGENT: { className: "TediAgentFixture", useSQLite: true },
					COLLAB_ROOM: { className: "CollabRoomFixture", useSQLite: true },
					ORGANIZATION_LOG: {
						className: "OrganizationLogStore",
						useSQLite: true,
					},
					ORGANIZATION_INTERACTIONS: {
						className: "OrganizationInteractionStore",
						useSQLite: true,
					},
				},
			},
		}),
	],
	test: {
		globalSetup: ["./test/core-postgres-global-setup.ts"],
		setupFiles: ["./test/storage-fence-setup.ts"],
		include: ["test/**/*.workerd.test.ts"],
		testTimeout: 30_000,
		fsModuleCache: false,
	},
});
