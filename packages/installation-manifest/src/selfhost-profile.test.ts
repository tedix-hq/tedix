import { describe, expect, test } from "bun:test";
import { parse } from "jsonc-parser";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	buildSelfhostProfile,
	CORE_APP_IDS,
	profileReport,
	rateLimiterEntry,
	type CoreAppId,
	type Json,
} from "./selfhost-profile";
import { readWorkerSourceConfig } from "./worker-source-config";

const fixture = {
	name: "demo-api",
	main: "src/index.ts",
	compatibility_date: "2026-05-14",
	observability: { enabled: true },
	env: {
		production: {
			vars: { ENVIRONMENT: "production", CORE_STORE: "d1" },
			hyperdrive: [
				{ binding: "CORE_HYPERDRIVE", id: "x" },
				{ binding: "CORE_HYPERDRIVE_CACHED", id: "y" },
			],
			ai: { binding: "AI" },
			r2_buckets: [
				{ binding: "FIRST", bucket_name: "shared", jurisdiction: "eu" },
				{ binding: "SECOND_ONE", bucket_name: "shared" },
			],
			durable_objects: {
				bindings: [
					{
						name: "LOCAL",
						class_name: "Local",
						script_name: "demo-api-production",
					},
					{ name: "REMOTE", class_name: "Remote", script_name: "demo-other" },
				],
			},
			migrations: [
				{ tag: "v1", new_sqlite_classes: ["Old"] },
				{ tag: "v2", renamed_classes: [{ from: "Old", to: "Local" }] },
				{ tag: "v3", new_sqlite_classes: ["Gone"] },
				{ tag: "v4", deleted_classes: ["Gone"] },
			],
			ratelimits: [
				{ name: "LIMIT", namespace_id: "1", simple: { limit: 5, period: 60 } },
			],
			services: [
				{ binding: "SELF_PEER", service: "demo-api", entrypoint: "E" },
				{ binding: "ELSEWHERE", service: "demo-unrelated" },
			],
			workflows: [
				{ binding: "W", name: "w", class_name: "W", limits: { steps: 1 } },
			],
		},
	},
} as Record<string, Json>;

describe("self-host profile", () => {
	const profile = buildSelfhostProfile({
		env: "production",
		apps: [{ id: "api", dir: "apps/api", config: fixture }],
	});
	const config = profile.workers[0]!.config;

	test("replaces Hyperdrive with the self-host connection variables and sets the Postgres store", () => {
		expect(config).not.toHaveProperty("hyperdrive");
		expect((config.vars as Record<string, Json>).CORE_STORE).toBe("postgres");
		expect(profile.workers[0]!.requiredSecrets).toEqual(["CORE_DATABASE_URL"]);
		expect(profile.workers[0]!.optionalSecrets).toEqual([
			"CORE_DATABASE_CACHED_URL",
		]);
	});

	test("gives a repeated R2 bucket its own name and records the split", () => {
		expect(config.r2_buckets).toEqual([
			{ binding: "FIRST", bucket_name: "shared" },
			{ binding: "SECOND_ONE", bucket_name: "shared-second-one" },
		]);
	});

	test("drops bindings the runtime cannot run and lists them", () => {
		expect(config).not.toHaveProperty("ai");
		expect(profile.droppedBindings).toContainEqual(
			expect.objectContaining({ key: "services", binding: "ELSEWHERE" }),
		);
		expect(profile.droppedBindings).toContainEqual(
			expect.objectContaining({ key: "durable_objects", binding: "REMOTE" }),
		);
	});

	test("keeps own-script durable objects, flattens migrations, serves rate limits by service", () => {
		expect(config.durable_objects).toEqual({
			bindings: [{ name: "LOCAL", class_name: "Local" }],
		});
		expect(config.migrations).toEqual([
			{ tag: "selfhost-v1", new_sqlite_classes: ["Local"] },
		]);
		expect(config.services).toEqual([
			{ binding: "SELF_PEER", service: "tedix-api", entrypoint: "E" },
			{ binding: "LIMIT", service: "tedix-rate-limiter", entrypoint: "LIMIT" },
			{ binding: "AI", service: "tedix-eu-providers", entrypoint: "Ai" },
		]);
		expect(rateLimiterEntry(profile.rateLimiter!)).toContain(
			'export const LIMIT = rateLimiterEntrypoint("LIMIT", 5, 60);',
		);
	});

	test("serves AI and Email from the EU providers Worker and leaves Browser unavailable", () => {
		const eu = buildSelfhostProfile({
			env: "production",
			apps: [
				{
					id: "api",
					dir: "apps/api",
					config: {
						name: "x",
						ai: { binding: "AI" },
						send_email: [{ name: "EMAIL" }],
						browser: { binding: "BROWSER" },
					},
				},
			],
		});
		const out = eu.workers[0]!.config;
		expect(out).not.toHaveProperty("ai");
		expect(out.services).toEqual([
			{ binding: "AI", service: "tedix-eu-providers", entrypoint: "Ai" },
			{ binding: "EMAIL", service: "tedix-eu-providers", entrypoint: "Email" },
		]);
		expect(eu.euProviders).toBe("tedix-eu-providers");
		expect(eu.droppedBindings.map((d) => d.binding)).toEqual(["BROWSER"]);
	});

	test("refuses a config key it has no rule for", () => {
		expect(() =>
			buildSelfhostProfile({
				env: "production",
				apps: [
					{ id: "api", dir: "apps/api", config: { name: "x", surprise: 1 } },
				],
			}),
		).toThrow("surprise");
	});
});

describe("checked-in core configs", () => {
	test("the committed report matches what the profile generates", async () => {
		const here = dirname(fileURLToPath(import.meta.url));
		const root = resolve(here, "../../..");
		const sources: Record<CoreAppId, string> = {
			api: "wrangler.jsonc",
			os: "cloudflare.config.ts",
			"workspace-do": "wrangler.jsonc",
			"tedi-runtime": "wrangler.jsonc",
			mcp: "cloudflare.config.ts",
		};
		const apps = await Promise.all(
			CORE_APP_IDS.map(async (id) => ({
				id,
				dir: `apps/${id}`,
				config: parse(
					await readWorkerSourceConfig(join(root, "apps", id, sources[id])),
				) as Record<string, Json>,
			})),
		);
		const generated = profileReport(
			buildSelfhostProfile({ apps, env: "production" }),
		);
		const committed = JSON.parse(
			readFileSync(join(here, "../selfhost/profile-report.json"), "utf8"),
		);
		expect(generated).toEqual(committed);
	}, 60_000);
});
