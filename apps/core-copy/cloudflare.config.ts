import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import { deployValues } from "@tedix/deploy-values";

const runtimeEnv = (
	globalThis as typeof globalThis & {
		process?: { env?: Record<string, string | undefined> };
	}
).process?.env;
const releaseSha = runtimeEnv?.GIT_SHA ?? runtimeEnv?.GITHUB_SHA ?? "unknown";
export const productionIngress = {
	workersDev: true,
	previewUrls: false,
} as const;

export default defineConfig(({ mode }) => {
	const production = mode === "production";
	// Live production values when TEDIX_DEPLOY_VALUES is set; otherwise every
	// lookup returns the placeholder beside it.
	const live = deployValues({ mode });
	const workerName = production
		? live.worker("core-copy", "public-installation-core-copy-production")
		: "public-installation-core-copy";

	return {
		...(live.active ? { accountId: live.account("") } : {}),
		worker: defineWorker({
			name: workerName,
			entrypoint: "src/index.ts",
			compatibilityDate: "2026-05-14",
			compatibilityFlags: ["nodejs_compat"],
			// Admin calls reach the workers.dev address; every route but /healthz
			// requires CORE_COPY_ADMIN_TOKEN.
			// A long copy request hashes and serializes many pages; raise the CPU
			// ceiling above the 30 s default (paid plans allow up to 5 minutes).
			limits: { cpuMs: 300_000 },
			workersDev: productionIngress.workersDev,
			previewUrls: productionIngress.previewUrls,
			logpush: true,
			observability: {
				enabled: true,
				logs: { invocationLogs: true, headSamplingRate: 1 },
				traces: { enabled: true, headSamplingRate: 0.25 },
			},
			// Live SQLite-backed class. Keep it with the same storage: a changed
			// storage is rejected and a deleted state drops every checkpoint.
			exports: {
				CheckpointDO: exports.durableObject({ storage: "sqlite" }),
			},
			env: {
				// Migrations need the schema owner's login. Only this Worker reads
				// this key; runtime Workers use `hyperdrive` or their own key.
				HYPERDRIVE: bindings.hyperdrive({
					id: live.hyperdrive(
						"coreCopyHyperdrive",
						"00000000000000000000000000000000",
					),
				}),
				COPY_CHECKPOINTS: bindings.durableObject({
					worker: workerName,
					exportName: "CheckpointDO",
				}),
				CORE_COPY_ADMIN_TOKEN: bindings.secret(),
				DO_JURISDICTION: bindings.text(production ? "eu" : ""),
				ENVIRONMENT: bindings.text(production ? "production" : "development"),
				GIT_SHA: bindings.text(releaseSha),
			},
		}),
	};
});
