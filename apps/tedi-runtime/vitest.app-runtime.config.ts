import path from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [
		cloudflareTest({
			main: path.resolve(import.meta.dirname, "test/app-runtime/worker.ts"),
			miniflare: {
				compatibilityDate: "2026-10-01",
				compatibilityFlags: ["nodejs_compat"],
				workerLoaders: { LOADER: {} },
				d1Databases: ["DB"],
				bindings: { SECRETS_MASTER_KEY: "fictional-app-test-key" },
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
		}),
	],
	test: {
		include: ["test/app-runtime/*.workerd.test.ts"],
		testTimeout: 15000,
		fsModuleCache: false,
	},
});
