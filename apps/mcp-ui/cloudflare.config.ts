import { bindings, defineConfig, defineWorker, triggers } from "cf/config";
import { deployValues } from "@tedix/deploy-values";

const runtimeEnv = (
	globalThis as typeof globalThis & {
		process?: { env?: Record<string, string | undefined> };
	}
).process?.env;
const releaseSha = runtimeEnv?.GIT_SHA ?? runtimeEnv?.GITHUB_SHA ?? "unknown";
// Shown wherever production takes a value from the private deploy values.
const PLACEHOLDER = "configured-via-private-overlay";
export const productionIngress = {
	workersDev: true,
	previewUrls: true,
} as const;

export default defineConfig(({ mode }) => {
	const production = mode === "production";
	// Live production values when Ship sets TEDIX_DEPLOY_VALUES; otherwise
	// every lookup returns the placeholder beside it.
	const live = deployValues({ mode });

	return {
		...(live.active ? { accountId: live.account("") } : {}),
		worker: defineWorker({
			name: production
				? live.worker("mcp-ui", "public-installation-mcp-ui-production")
				: "public-installation-mcp-ui",
			// The Astro adapter's vite plugin turns this package entrypoint into
			// the Worker under .cloudflare/output during `astro build`; Ship deploys the built
			// Worker with these resolved bindings.
			entrypoint: "@astrojs/cloudflare/entrypoints/server",
			compatibilityDate: "2026-05-14",
			compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
			workersDev: productionIngress.workersDev,
			previewUrls: productionIngress.previewUrls,
			...(live.active
				? {
						domains: live.domains("mcp-ui", []),
						triggers: live
							.routes("mcp-ui", [])
							.map((route) => triggers.fetch(route)),
					}
				: {}),
			logpush: true,
			cache: { enabled: false },
			observability: {
				enabled: true,
				logs: { invocationLogs: true, headSamplingRate: 1 },
				traces: { enabled: true, headSamplingRate: 0.01 },
			},
			env: {
				ASSETS: bindings.assets(),
				ENVIRONMENT: bindings.text(production ? "production" : "development"),
				GIT_SHA: bindings.text(releaseSha),
				API_URL: bindings.text(live.vars("mcp-ui", "API_URL", PLACEHOLDER)),
				PUBLIC_API_URL: bindings.text(
					live.vars("mcp-ui", "PUBLIC_API_URL", PLACEHOLDER),
				),
				MCP_URL: bindings.text(live.vars("mcp-ui", "MCP_URL", PLACEHOLDER)),
				MCP_UI_URL: bindings.text(
					live.vars("mcp-ui", "MCP_UI_URL", PLACEHOLDER),
				),
			},
		}),
	};
});
