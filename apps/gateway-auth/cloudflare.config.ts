import { bindings, defineConfig, defineWorker } from "cf/config";
import { deployValues } from "@tedix/deploy-values";

const runtimeEnv = (
	globalThis as typeof globalThis & {
		process?: { env?: Record<string, string | undefined> };
	}
).process?.env;
const releaseSha = runtimeEnv?.GIT_SHA ?? runtimeEnv?.GITHUB_SHA ?? "unknown";
export const productionIngress = {
	workersDev: false,
	previewUrls: false,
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
				? live.worker(
						"gateway-auth",
						"public-installation-gateway-auth-production",
					)
				: "public-installation-gateway-auth",
			entrypoint: "src/index.ts",
			compatibilityDate: "2026-05-14",
			// As in apps/api: the runtime parses a module when something first
			// imports it, so a grant check does not pay for the session check.
			compatibilityFlags: [
				"nodejs_compat",
				"global_fetch_strictly_public",
				"new_module_registry",
			],
			// No address of its own: only the gateway's service binding reaches it.
			workersDev: productionIngress.workersDev,
			previewUrls: productionIngress.previewUrls,
			// Production runs fetch handlers next to the core Postgres database.
			...(production ? { placement: { region: "aws:eu-central-1" } } : {}),
			logpush: true,
			observability: {
				enabled: true,
				logs: { invocationLogs: true, headSamplingRate: 1 },
				traces: { enabled: true, headSamplingRate: 0.05 },
			},
			env: {
				// The config the API uses. Local lanes use CORE_DATABASE_URL.
				...(production
					? {
							CORE_HYPERDRIVE: bindings.hyperdrive({
								id: live.hyperdriveOr(
									"apiCoreHyperdrive",
									live.hyperdrive(
										"hyperdrive",
										"00000000000000000000000000000000",
									),
								),
							}),
						}
					: {}),
				CORE_STORE: bindings.text("postgres"),
				ENVIRONMENT: bindings.text(production ? "production" : "development"),
				GIT_SHA: bindings.text(releaseSha),
				...(production
					? {
							DESCOPE_PROJECT_ID: bindings.secret(),
							DESCOPE_BASE_URL: bindings.secret(),
							// Reads consent, client registration and membership live.
							DESCOPE_MANAGEMENT_KEY: bindings.secret(),
						}
					: {
							// `bun dev` (scripts/dev-local.ts) passes disabled Descope
							// placeholders, so a local check never reaches the live project.
							DESCOPE_PROJECT_ID: bindings.text(
								runtimeEnv?.DESCOPE_PROJECT_ID || "local-development-disabled",
							),
							DESCOPE_BASE_URL: bindings.text(
								runtimeEnv?.DESCOPE_BASE_URL || "http://127.0.0.1:9",
							),
						}),
			},
		}),
	};
});
