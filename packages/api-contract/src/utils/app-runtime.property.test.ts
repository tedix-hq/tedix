import { strict as assert } from "node:assert";
import { describe, expect, it } from "vite-plus/test";
import {
	APP_RUNTIME_OPERATIONS,
	AppRuntimeFilesSchema,
	type AppRuntimeOperation,
	AppRuntimeRoleSchema,
} from "../schemas/os-app-runtime";
import {
	appRuntimeCodeId,
	appRuntimeLoaderManifest,
	appRuntimePermission,
	loadAppRuntimeWorker,
} from "./app-runtime";

/**
 * Property tests for the app runtime's authority boundary. The role x
 * operation x grant space is small enough to enumerate exhaustively, so every
 * combination is checked rather than sampled.
 */

const ROLES = AppRuntimeRoleSchema.options;
const OPERATIONS = APP_RUNTIME_OPERATIONS;
const GRANT_GATED = new Set<AppRuntimeOperation>([
	"outputs.read",
	"outputs.patch",
	"outputs.write",
	"connections.call",
	"skills.read",
	"skills.run",
	"work.read",
]);

function subsets<T>(items: readonly T[]): T[][] {
	return items.reduce<T[][]>(
		(all, item) => all.concat(all.map((set) => [...set, item])),
		[[]],
	);
}

const GRANT_OPERATION_SETS = subsets(OPERATIONS);
const SLOTS = [undefined, "", "sheet", "other", "__proto__"];

function* everyCase() {
	for (const role of ROLES)
		for (const operation of OPERATIONS)
			for (const operations of GRANT_OPERATION_SETS)
				for (const slot of SLOTS)
					yield {
						role,
						operation,
						slot,
						grants: [{ slot: "sheet", operations }],
					};
}

describe("app runtime permission matrix, exhaustively", () => {
	it("allows only what both the role and the manifest grant name", () => {
		for (const input of everyCase()) {
			const decision = appRuntimePermission(input);
			const roleAllows =
				input.role === "owner" ||
				input.role === "build" ||
				(input.role === "use" &&
					(input.operation === "app.call" ||
						input.operation === "outputs.read" ||
						input.operation === "skills.read" ||
						input.operation === "work.read")) ||
				// A link visitor who may edit: what `use` may, plus saving files.
				(input.role === "edit" &&
					(input.operation === "app.call" ||
						input.operation === "outputs.read" ||
						input.operation === "outputs.patch" ||
						input.operation === "outputs.write" ||
						input.operation === "skills.read" ||
						input.operation === "work.read"));
			const granted =
				input.slot === "sheet" &&
				input.grants[0]!.operations.includes(input.operation);
			const expected =
				roleAllows && (!GRANT_GATED.has(input.operation) || granted);
			if (decision.allowed !== expected) {
				assert.equal(decision.allowed, expected, JSON.stringify(input));
			}
		}
	});

	it("does not resolve a grant through the prototype chain", () => {
		for (const role of ROLES)
			expect(
				appRuntimePermission({
					role,
					operation: "outputs.read",
					grants: [],
					slot: "__proto__",
				}).allowed,
			).toBe(false);
	});
});

/** Deterministic PRNG so failures reproduce. */
function random(seed: number) {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function randomFiles(next: () => number): Record<string, string> {
	const files: Record<string, string> = {
		"server.js": `export class App { n() { return ${Math.floor(next() * 1e6)}; } }`,
		"client.js": `/* ${next()} */`,
	};
	const extra = Math.floor(next() * 4);
	for (let i = 0; i < extra; i += 1)
		files[`part-${i}.${["js", "json", "txt"][i % 3]}`] = String(next());
	return files;
}

describe("loader manifest invariants", () => {
	it("never grants network, ambient env or caller-chosen flags, for any files or options", async () => {
		const next = random(20261025);
		for (let i = 0; i < 200; i += 1) {
			const files = randomFiles(next);
			const hostile = {
				validation: next() > 0.5,
				compatibilityDate: next() > 0.5 ? "2026-10-01" : undefined,
				invocation:
					next() > 0.3
						? {
								config: {
									globalOutbound: "https://example.test",
									compatibilityFlags: ["nodejs_compat"],
									LOADER: true,
								},
								tails: [],
							}
						: undefined,
				// Not part of the options type; a caller must not be able to smuggle them.
				globalOutbound: { fetch: () => undefined },
				compatibilityFlags: ["nodejs_compat"],
				env: { SECRETS_MASTER_KEY: "leak" },
			};
			for (const manifest of [
				appRuntimeLoaderManifest(files, hostile),
				await new Promise<ReturnType<typeof appRuntimeLoaderManifest>>(
					(resolve) => {
						loadAppRuntimeWorker(
							{
								get: (_id, code) => {
									void code().then(resolve);
									return null;
								},
							},
							"fictional-code-id",
							files,
							hostile,
						);
					},
				),
			]) {
				expect(manifest.globalOutbound).toBeNull();
				expect(manifest.compatibilityFlags).toEqual([
					"disallow_importable_env",
					"nodejs_als",
				]);
				expect(Object.keys(manifest.env)).toEqual(["CONFIG"]);
				expect(manifest.env.CONFIG).toEqual(hostile.invocation?.config ?? {});
				expect(Object.keys(manifest).sort()).toEqual([
					"compatibilityDate",
					"compatibilityFlags",
					"env",
					"globalOutbound",
					"mainModule",
					"modules",
					"tails",
				]);
				expect(manifest.modules[manifest.mainModule]).toBeTypeOf("string");
				if (hostile.validation)
					expect(manifest.mainModule).toBe("__tedix_validate.js");
				else if (hostile.invocation)
					expect(manifest.mainModule).toBe("__tedix_invocation.js");
				else expect(manifest.mainModule).toBe("server.js");
			}
		}
	});

	it("rejects module paths that could escape one flat directory", () => {
		for (const name of [
			"../server.js",
			"a/b.js",
			"/abs.js",
			"Server.js",
			".hidden.js",
			"x.mjs",
			"x.wasm",
			"x.js\u0000",
			"cloudflare:workers.js",
			"node:fs.js",
		])
			expect(
				AppRuntimeFilesSchema.safeParse({
					"server.js": "",
					"client.js": "",
					[name]: "",
				}).success,
				JSON.stringify(name),
			).toBe(false);
	});

	it("separates tenants, workspaces, apps, revisions and drafts in the loader identity", () => {
		const base = {
			organizationId: "org_blueharbor",
			workspaceId: "11111111-1111-4111-8111-111111111111",
			gadgetId: "22222222-2222-4222-8222-222222222222",
			revision: 1,
		};
		const variants = [
			base,
			{ ...base, organizationId: "org_northwind" },
			{ ...base, workspaceId: "33333333-3333-4333-8333-333333333333" },
			{ ...base, gadgetId: "44444444-4444-4444-8444-444444444444" },
			{ ...base, revision: 2 },
			{ ...base, draftId: "55555555-5555-4555-8555-555555555555" },
			{ ...base, codeDigest: "a".repeat(64) },
			{ ...base, codeDigest: "b".repeat(64) },
		];
		expect(new Set(variants.map(appRuntimeCodeId)).size).toBe(variants.length);
	});
});
