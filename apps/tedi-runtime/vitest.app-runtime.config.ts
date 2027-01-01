import { createRequire } from "node:module";
import path from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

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
			main: path.resolve(import.meta.dirname, "test/app-runtime/worker.ts"),
			additionalExports: { BillingReadCounter: "DurableObject" },
			miniflare: {
				compatibilityDate: "2026-10-01",
				compatibilityFlags: ["nodejs_compat"],
				workerLoaders: { LOADER: {} },
				bindings: {
					SECRETS_MASTER_KEY: "fictional-app-test-key",
					CORE_STORE: "postgres",
					CORE_DATABASE_URL: inject("coreDatabaseUrl"),
				},
				serviceBindings: {
					API_SERVICE: async (request) => {
						const body = (await request.json()) as {
							json?: {
								events?: Array<{
									outcome?: string;
									logs?: Array<{ message: string }>;
								}>;
								operation?: string;
								args?: { decision?: string };
							};
						};
						if (body.json?.operation === "work.read")
							return Response.json({
								json: { rows: [{ id: "fixture-item" }] },
							});
						if (body.json?.operation === "goals.read")
							return Response.json({
								json: { goals: [{ id: "fixture-goal" }] },
							});
						if (body.json?.operation === "skills.read")
							return Response.json({ json: { run: { id: "fixture-run" } } });
						if (body.json?.operation === "connections.call") {
							const status = body.json.args?.decision ?? "pending";
							if (status === "revoked")
								return new Response("Revoked", { status: 403 });
							return Response.json({
								json:
									status === "approved"
										? { events: ["fixture-event"] }
										: { approval: { approved: false, status } },
							});
						}
						if (
							body.json?.events?.some(
								(event) => event.outcome === "fixture_rejected",
							)
						)
							return new Response("Rejected", { status: 400 });
						if (
							body.json?.events?.some(
								(event) =>
									event.outcome === "fixture_unavailable" ||
									event.logs?.some((log) =>
										log.message.includes("fixture_hold_trace"),
									),
							)
						)
							return new Response("Unavailable", { status: 503 });
						return Response.json({ json: { recorded: true } });
					},
				},
				durableObjects: {
					WORKSPACE_APP_HOST: {
						className: "WorkspaceAppHostDO",
						useSQLite: true,
					},
				},
			},
		})),
	],
	test: {
		globalSetup: ["../../packages/db/src/test/worker-postgres-global-setup.ts"],
		include: ["test/app-runtime/*.workerd.test.ts"],
		testTimeout: 15000,
		fsModuleCache: false,
	},
});
