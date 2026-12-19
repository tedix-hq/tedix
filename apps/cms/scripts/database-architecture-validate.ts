#!/usr/bin/env bun

import { parseArgs } from "node:util";
import { probeLiveTenants } from "./database-architecture-live-probes";
import { checkDatabaseArchitectureSource } from "./database-architecture-source-checks";

const { values } = parseArgs({
	options: {
		help: { default: false, type: "boolean" },
		json: { default: false, type: "boolean" },
		live: { default: false, type: "boolean" },
		"live-samples": { default: "2", type: "string" },
		"live-timeout-ms": { default: "45000", type: "string" },
		"assert-runtime": { default: false, type: "boolean" },
		"internal-token-env": {
			default: "CMS_INTERNAL_AUTH_TOKEN",
			type: "string",
		},
	},
	strict: true,
});

if (values.help) {
	console.log(`Usage: bun run cms:database-architecture:validate [--json] [--live] [--assert-runtime]

Validates the Tedix CMS tenant database architecture contract:
  - production tenant bundles use Emdash durableObjects() SQLite.
  - the embedded template snapshot matches the locked tenant starter.
  - cms-runtime declares EmDashDB and injects a serializable DB_DO RPC stub
    through Worker Loader.
  - docs and get_site_overview expose the same database-runtime contract.

With --live, fetches the configured public CMS routes twice by default and
captures Emdash db.count/rpc.count. Use --live-samples=N to change the sample
count.

Use --assert-runtime to call the protected runtime diagnostic endpoint and
require each tenant's active R2 bundle to report databaseAdapter =
durableObjects. It requires the internal token in CMS_INTERNAL_AUTH_TOKEN by
default; override with --internal-token-env=NAME.
`);
	process.exit(0);
}

const liveTimeoutMs = Math.max(
	1000,
	Math.min(120_000, Number(values["live-timeout-ms"]) || 45_000),
);
const liveSamples = Math.max(
	1,
	Math.min(5, Math.trunc(Number(values["live-samples"]) || 2)),
);
const internalTokenEnv = String(values["internal-token-env"]);
const needsInternalToken = Boolean(values["assert-runtime"]);

const { checks, databaseRuntime } = await checkDatabaseArchitectureSource();
const liveResults = values.live
	? await probeLiveTenants({
			samples: liveSamples,
			timeoutMs: liveTimeoutMs,
			runtimeAuth: needsInternalToken
				? {
						token:
							process.env[internalTokenEnv] ??
							process.env.TEDIX_CMS_INTERNAL_AUTH_TOKEN,
						tokenEnv: internalTokenEnv,
					}
				: undefined,
		})
	: [];
const liveRuntimeOk =
	!values.live ||
	!needsInternalToken ||
	liveResults.every((result) => result.databaseRuntime?.ok === true);
const liveOk =
	!values.live || (liveResults.every((result) => result.ok) && liveRuntimeOk);
const ok = checks.every((check) => check.ok) && liveOk;
const result = {
	checks,
	databaseRuntime,
	live: values.live
		? {
				ok: liveOk,
				runtime: liveRuntimeOk,
				requireRuntime: needsInternalToken,
				samples: liveSamples,
				results: liveResults,
			}
		: undefined,
	ok,
};

if (values.json) {
	console.log(JSON.stringify(result, null, 2));
} else {
	for (const check of checks) {
		console.log(`${check.ok ? "ok" : "fail"} ${check.name}: ${check.detail}`);
	}
	const {
		starterAdapter,
		durableObjectsEnabled,
		runtimeSupportsDurableObjects,
	} = databaseRuntime;
	console.log(
		`database=${starterAdapter} durableObjectsEnabled=${durableObjectsEnabled} runtimeSupportsDurableObjects=${runtimeSupportsDurableObjects}`,
	);
	for (const probe of liveResults) {
		const samples = probe.samples
			.map(
				(sample) =>
					`#${sample.sample}:${sample.status ?? "ERR"}:${sample.metrics.dbCount ?? "missing"}`,
			)
			.join(" -> ");
		console.log(
			`${probe.ok ? "ok" : "fail"} live ${probe.tenant}: status=${probe.status ?? "ERR"} db.count=${probe.metrics.dbCount ?? "missing"} rpc.count=${probe.metrics.rpcCount ?? "missing"} samples=${samples} final=${probe.finalUrl}`,
		);
		const runtime = probe.databaseRuntime;
		if (runtime) {
			console.log(
				`${runtime.ok ? "ok" : "fail"} database-runtime ${probe.tenant}: activeBundleVersion=${runtime.activeBundleVersion ?? "missing"} activeBundleDatabaseAdapter=${runtime.activeBundleDatabaseAdapter ?? "missing"} mainModule=${runtime.activeBundleMainModule ?? "missing"} moduleCount=${runtime.activeBundleModuleCount ?? "missing"} status=${runtime.status ?? "ERR"} endpoint=${runtime.endpoint}${runtime.error ? ` error=${runtime.error}` : ""}`,
			);
		}
	}
}

if (!ok) process.exit(1);
