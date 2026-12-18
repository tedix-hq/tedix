import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import { parse } from "jsonc-parser";
import { developerInstallationManifest } from "./developer-example";
import {
	createWranglerOverlay,
	renderWranglerSecretNames,
} from "./wrangler-overlay";

const repositoryRoot = resolve(import.meta.dirname, "../../..");
const sourcePath = resolve(repositoryRoot, "apps/api/wrangler.jsonc");

function source(): string {
	return readFileSync(sourcePath, "utf8");
}

/**
 * The account and database identifiers the overlay must strip are read back out
 * of the private source config rather than copied here: a literal in this file
 * would ship verbatim in the OSS export (only `wrangler.jsonc` is sanitized on
 * the way out), and a copy also silently stops testing anything the day the
 * source config is repointed. The public export already ships that config
 * sanitized (no account id, zeroed D1 id), so there is less to strip there.
 */
function sourceProductionIdentifiers(): string[] {
	const config = parse(source()) as {
		account_id?: unknown;
		d1_databases?: { database_id?: unknown }[];
	};
	const identifiers = [
		config.account_id,
		...(config.d1_databases ?? []).map((database) => database?.database_id),
	].filter(
		(value): value is string => typeof value === "string" && value.length > 0,
	);
	const isPublicExport = !existsSync(
		resolve(repositoryRoot, "scripts/oss/public-files.json"),
	);
	if (!isPublicExport && identifiers.length < 2) {
		throw new Error(
			"the source Wrangler config declares no account id and D1 database id to strip",
		);
	}
	return identifiers;
}

const productionMarkers = [
	...sourceProductionIdentifiers(),
	"tedix.dev",
	"tedi.club",
	["pass:", "//"].join(""),
];

function manifest(): Record<string, any> {
	return structuredClone(developerInstallationManifest);
}

describe("Wrangler installation overlay", () => {
	test("sorts bindings, routes, and vars by code unit", () => {
		const input = manifest();
		const [worker] = input.workers;
		worker.bindings.push(
			{ kind: "r2", name: "AA", resource: "artifact-bucket" },
			{ kind: "r2", name: "A", resource: "artifact-bucket" },
		);
		worker.routes = ["ä", "z"].map((segment) => ({
			kind: "pattern",
			pattern: `workers.example.invalid/${segment}/*`,
			domain: "application-domain",
		}));
		worker.vars = { A_Z: "first in input", AZ: "first in output" };

		const { config } = createWranglerOverlay({
			manifest: input,
			sourceConfig: source(),
			workerId: "control-api",
		});

		expect(config.r2_buckets).toEqual(
			["A", "AA", "ARTIFACTS"].map((binding) => ({
				binding,
				bucket_name: "acme-developer-artifacts",
			})),
		);
		expect(config.routes).toEqual(
			["z", "ä"].map((segment) => ({
				pattern: `workers.example.invalid/${segment}/*`,
				zone_name: "workers.example.invalid",
			})),
		);
		expect(Object.keys(config.vars ?? {}).slice(0, 2)).toEqual(["AZ", "A_Z"]);
	});

	test("strips production identifiers, source environments, and source bindings", () => {
		const result = createWranglerOverlay({
			manifest: developerInstallationManifest,
			sourceConfig: source(),
			workerId: "control-api",
		});
		for (const marker of productionMarkers)
			expect(result.text).not.toContain(marker);
		expect(result.config.env).toBeUndefined();
		expect(result.config.flagship).toBeUndefined();
		expect(result.config.ai_search_namespaces).toBeUndefined();
		expect(result.config.send_email).toBeUndefined();
		// Script-scoped, coordinate-free features must survive the overlay: the
		// rate limiter fails closed (503s every request) when its binding is
		// missing, and CF_VERSION_METADATA is read unguarded on the version route.
		expect(result.config.ratelimits).toEqual(
			(parse(source()) as Record<string, unknown>).ratelimits,
		);
		expect(result.config.version_metadata).toEqual({
			binding: "CF_VERSION_METADATA",
		});
	});

	test("returns secret names separately and never copies source secret declarations", () => {
		const result = createWranglerOverlay({
			manifest: developerInstallationManifest,
			sourceConfig: source(),
			workerId: "control-api",
		});
		expect(result.requiredSecrets).toEqual(["DESCOPE_MANAGEMENT_KEY"]);
		expect(
			result.requiredSecrets.some((name) => name.startsWith("STRIPE_")),
		).toBe(false);
		expect(result.config.secrets).toBeUndefined();
		expect(result.text).not.toContain("DESCOPE_MANAGEMENT_KEY");
		const artifact = renderWranglerSecretNames(
			"control-api",
			result.requiredSecrets,
		);
		expect(JSON.parse(artifact)).toEqual({
			requiredSecrets: ["DESCOPE_MANAGEMENT_KEY"],
			workerId: "control-api",
		});
		expect(() =>
			createWranglerOverlay({
				manifest: developerInstallationManifest,
				sourceConfig:
					'{ "main": "src/index.ts", "define": { "API_TOKEN": "plaintext" } }',
				workerId: "control-api",
			}),
		).toThrow("looks like an inline secret value");
	});

	test("requires installation-ready certification only in deploy mode", () => {
		expect(() =>
			createWranglerOverlay({
				manifest: developerInstallationManifest,
				mode: "deploy",
				sourceConfig: source(),
				workerId: "control-api",
			}),
		).toThrow("Deploy overlay requires certified installation-ready");

		const certified = manifest();
		certified.certification.status = "certified";
		certified.certification.level = "installation-ready";
		expect(
			createWranglerOverlay({
				manifest: certified,
				mode: "deploy",
				sourceConfig: source(),
				workerId: "control-api",
			}).config.name,
		).toBe("acme-control-api");
	});
});
