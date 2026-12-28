import { generateKeyPairSync } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

// A throwaway checkpoint signing key, made for each test run.
const signingKey = generateKeyPairSync("ed25519")
	.privateKey.export({ type: "pkcs8", format: "der" })
	.toString("base64");

// Isolated from production bindings: every binding here is a local fixture.
export default defineConfig({
	resolve: {
		alias: {
			// Only the global setup uses postgres.js, and it runs in Node; the Worker
			// conditions of this config would pick the build for Cloudflare sockets.
			postgres: createRequire(
				path.resolve(import.meta.dirname, "../../packages/db/package.json"),
			).resolve("postgres"),
		},
	},
	plugins: [
		cloudflareTest(({ inject }) => ({
			main: path.resolve(import.meta.dirname, "test/worker.ts"),
			additionalExports: {
				InternalEntrypoint: "WorkerEntrypoint",
				WorkspacePiFacet: "DurableObject",
			},
			miniflare: {
				compatibilityDate: "2026-05-14",
				compatibilityFlags: ["nodejs_compat"],
				workerLoaders: { LOADER: {} },
				r2Buckets: ["R2_BUCKET", "SKILL_ARTIFACTS"],
				serviceBindings: { API_SERVICE: { name: "fixture-api" } },
				workers: [
					{
						name: "fixture-api",
						modules: true,
						compatibilityDate: "2026-05-14",
						script: `
							import { WorkerEntrypoint } from "cloudflare:workers";
							export default class extends WorkerEntrypoint {
								readWorkspaceOrganization({ senderSubject, read }) {
									if (senderSubject !== "u1" || read.action !== "searchMemory")
										throw new Error("Unexpected organization memory request");
									return { facts: [{ content: "Orchard launch phrase" }] };
								}
							}
						`,
					},
				],
				bindings: {
					DO_JURISDICTION: "",
					ENVIRONMENT: "test",
					CORE_STORE: "postgres",
					CORE_DATABASE_URL: inject("coreDatabaseUrl"),
					CHANGE_RECORD_SIGNING_KEY: signingKey,
				},
				durableObjects: {
					WORKSPACE: { className: "WorkspaceDO", useSQLite: true },
					SHIPPED_WORKSPACE: {
						className: "ShippedWorkspaceDO",
						useSQLite: true,
					},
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
		})),
	],
	test: {
		globalSetup: ["../../packages/db/src/test/worker-postgres-global-setup.ts"],
		// The files of one run share one core database. `test:workers` starts
		// four runs side by side, each with a database of its own.
		fileParallelism: false,
		setupFiles: ["./test/storage-fence-setup.ts"],
		include: ["test/**/*.workerd.test.ts"],
		testTimeout: 30_000,
		// The default of 1 s is too short to start a turn on a busy machine.
		expect: { poll: { timeout: 10_000 } },
		fsModuleCache: false,
	},
});
