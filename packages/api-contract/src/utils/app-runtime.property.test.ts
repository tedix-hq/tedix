import { strict as assert } from "node:assert";
import { describe, expect, it } from "vite-plus/test";
import {
	APP_RUNTIME_OPERATIONS,
	AppRuntimeFilesSchema,
	AppRuntimeRoleSchema,
} from "../schemas/os-app-runtime";
import { appRuntimeCodeId, appRuntimePermission } from "./app-runtime";
import { loadAppRuntimeWorker } from "./app-runtime-loader";

/**
 * Property tests for the app runtime's authority boundary. The role x
 * operation x grant space is small enough to enumerate exhaustively, so every
 * combination is checked rather than sampled.
 */

const ROLES = AppRuntimeRoleSchema.options;
const OPERATIONS = APP_RUNTIME_OPERATIONS;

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
			const canUse =
				input.operation === "app.call" ||
				input.operation === "outputs.read" ||
				input.operation === "skills.read" ||
				input.operation === "work.read";
			const roleAllows =
				input.role === "owner" ||
				input.role === "build" ||
				(input.role === "use" &&
					(canUse ||
						input.operation === "outputs.versions" ||
						input.operation === "goals.read")) ||
				(input.role === "edit" &&
					(canUse ||
						input.operation === "outputs.patch" ||
						input.operation === "outputs.write"));
			const granted =
				input.slot === "sheet" &&
				input.grants[0]!.operations.includes(input.operation);
			const expected =
				roleAllows && (input.operation === "app.call" || granted);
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

describe("loader manifest invariants", () => {
	const invocation = {
		config: {
			globalOutbound: "https://example.test",
			compatibilityFlags: ["nodejs_compat"],
			LOADER: true,
		},
		tails: [],
	};

	it.each([
		{ validation: false, invocation: undefined, entry: "server.js" },
		{ validation: false, invocation, entry: "__tedix_invocation.js" },
		{ validation: true, invocation: undefined, entry: "__tedix_validate.js" },
		{ validation: true, invocation, entry: "__tedix_validate.js" },
	])(
		"isolates $entry from caller-supplied bindings, network and flags ($#)",
		async ({ validation, invocation, entry }) => {
			const hostile = {
				validation,
				invocation,
				globalOutbound: { fetch: () => undefined },
				compatibilityFlags: ["nodejs_compat"],
				env: { SECRETS_MASTER_KEY: "leak" },
				LOADER: true,
			};
			const manifest = await loadAppRuntimeWorker(
				{ get: (_id, code) => code() },
				"fictional-code-id",
				{ "server.js": "export class App {}", "client.js": "" },
				hostile,
			);
			expect(manifest.globalOutbound).toBeNull();
			expect(new Set(manifest.compatibilityFlags)).toEqual(
				new Set(["disallow_importable_env", "nodejs_als"]),
			);
			expect(manifest.env).toStrictEqual({ CONFIG: invocation?.config ?? {} });
			expect(manifest).not.toHaveProperty("LOADER");
			expect(manifest.mainModule).toBe(entry);
			expect(manifest.modules[entry]).toBeTypeOf("string");
		},
	);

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
