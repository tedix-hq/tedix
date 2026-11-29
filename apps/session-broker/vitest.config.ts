import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [
		cloudflareTest({
			config: true,
			remoteBindings: false,
			miniflare: {
				serviceBindings: {
					API_SERVICE: { name: "fixture-api" },
				},
				// Run the API fixture inside workerd rather than a Node-loopback JS
				// service binding so logout invalidation never contends with Vitest on
				// the Node event loop.
				workers: [
					{
						name: "fixture-api",
						compatibilityDate: "2026-08-17",
						modules: [
							{
								type: "ESModule",
								path: "fixture-api.mjs",
								contents: `export default {
	fetch(request) {
		const url = new URL(request.url);
		if (
			url.pathname === "/__internal/identity-cache/invalidate" &&
			request.method === "POST"
		) {
			return new Response(null, { status: 204 });
		}
		return new Response("Unavailable in tests", { status: 503 });
	},
};`,
							},
						],
					},
				],
				// The config binds both classes by this Worker's name. The pool runs the
				// Worker under its own runner name, so bind them as local classes.
				durableObjects: {
					SESSION_ROTATION: {
						className: "SessionRotationOwner",
						useSQLite: true,
					},
					SESSION_INTENTS: { className: "SessionIntentOwner", useSQLite: true },
				},
				// Tests must not inherit private deployment values or export placeholders.
				bindings: {
					DESCOPE_BASE_URL: "https://auth.tedix.dev",
					DESCOPE_PROJECT_ID: "test-project",
					GIT_SHA: "test-release-sha",
				},
			},
		}),
	],
	test: {
		// workerd cannot read Vitest's on-disk module cache (default since 5.0.4).
		fsModuleCache: false,
		globals: true,
		include: ["src/**/*.test.ts"],
		// Multi-DO SQLite migration + isolated-storage teardown can exceed the 5s
		// default on hosted Ubuntu runners.
		testTimeout: 15_000,
	},
});
