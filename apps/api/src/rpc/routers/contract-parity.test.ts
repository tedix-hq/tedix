/**
 * Contract/router parity guard.
 *
 * The server implements apiRouter independently of the unprefixed ROUTERS
 * map used by tool projection and OpenAPI. Typed clients use that same map
 * with the /v1 prefix applied by apiContract. Check every nested procedure
 * against the implementation so serving a route cannot silently omit it
 * from the contract.
 */

import { readdir } from "node:fs/promises";
import { Procedure, unlazy } from "@orpc/server";
import { apiContract } from "@tedix/api-contract/contracts/api";
import {
	ROUTERS,
	resolveContractEndpoint,
} from "@tedix/api-contract/utils/contract-routers";
import {
	procedureInputSchema,
	procedureOutputSchema,
} from "@tedix/api-contract/utils/procedure-schemas";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import {
	planToolSchemaSyncProjection,
	resolveEffectiveToolSchemaSyncOptions,
} from "../../services/tool-schema-sync-plan";
import baseline from "../fleet-authority-guards.json";
import { withFleetAuthority } from "../orpc";
import { withBundledCatalog } from "./catalog/policy-quality";
import { apiRouter } from "./index";

/** Keep full nested paths: matching namespaces can hide missing procedures. */
function procedures(
	node: unknown,
	path: string[] = [],
	out = new Map<string, object>(),
): Map<string, object> {
	if (!node || typeof node !== "object") return out;
	if ("~orpc" in node) {
		out.set(path.join("/"), node);
	} else if (Object.getPrototypeOf(node) === Object.prototype) {
		for (const [key, child] of Object.entries(node))
			procedures(child, [...path, key], out);
	}
	return out;
}

function expectSchemas(actual: object, contract: object, path: string) {
	// Contract-first routers inherit the schema objects themselves. Identity
	// also catches transforms/refinements that JSON Schema cannot represent.
	expect(procedureInputSchema(actual), `${path} input`).toBe(
		procedureInputSchema(contract),
	);
	expect(procedureOutputSchema(actual), `${path} output`).toBe(
		procedureOutputSchema(contract),
	);
}

const declared = procedures(apiContract);
const registered = procedures(ROUTERS);
type GuardPolicy =
	| { guard: "namespace"; tenantExceptions: string[] }
	| { guard: "procedures"; commercialProcedures: string[] };

const policies = baseline.namespaces as Record<string, GuardPolicy>;

interface ProcedureGuardState {
	namespace: string;
	/** Procedure path inside the namespace, dot-joined for nested groups. */
	name: string;
	guarded: boolean;
	bundledCatalog: boolean;
}

/**
 * `unlazyRouter` awaits every namespace loader in turn, so the ~75 router
 * module graphs are transformed one after another. Load siblings concurrently
 * instead: the same modules are imported, but wall time no longer stacks up
 * when the machine is busy.
 */
async function unlazyConcurrently(node: unknown): Promise<unknown> {
	if (node instanceof Procedure) return node;
	if (!node || typeof node !== "object") return node;
	const entries = await Promise.all(
		Object.entries(node).map(async ([key, item]) => {
			const { default: loaded } = await unlazy(item);
			return [key, await unlazyConcurrently(loaded)] as const;
		}),
	);
	return Object.fromEntries(entries);
}

let implemented: Map<string, object>;
let inventory: ProcedureGuardState[];
beforeAll(async () => {
	implemented = procedures(await unlazyConcurrently(apiRouter));
	inventory = [...implemented].map(([path, procedure]) => {
		const [namespace = "", ...parts] = path.split("/");
		const internal = (
			procedure as {
				"~orpc": { orderedMiddlewares?: Array<{ middleware: unknown }> };
			}
		)["~orpc"];
		const middlewares = (internal.orderedMiddlewares ?? []).map(
			(entry) => entry.middleware,
		);
		const bundledCatalog = middlewares.includes(withBundledCatalog);
		return {
			namespace,
			name: parts.join("."),
			guarded: middlewares.includes(withFleetAuthority) || bundledCatalog,
			bundledCatalog,
		};
	});
	// Loading the lazy API-router module graphs is the slow setup step. Shared
	// runners need more headroom than the default two-minute hook bound.
}, 300_000);

describe("contract/router parity", () => {
	it("implements exactly every declared procedure with its input and output schemas", () => {
		expect([...implemented.keys()].sort()).toEqual([...declared.keys()].sort());
		expect([...registered.keys()].sort()).toEqual([...declared.keys()].sort());
		for (const [path, contract] of declared) {
			const router = implemented.get(path)!;
			expect(router, path).toBeInstanceOf(Procedure);
			expectSchemas(router, contract, path);
			expectSchemas(registered.get(path)!, contract, path);
		}
	});

	it("registers every procedure exported from the contracts directory", async () => {
		const directory = new URL(
			"../../../../../packages/api-contract/src/contracts/",
			import.meta.url,
		);
		const leaves = [...registered.entries()];
		const files = (await readdir(directory, { recursive: true })).filter(
			(file) =>
				file.endsWith(".ts") && !file.endsWith(".test.ts") && file !== "api.ts",
		);
		for (const file of files) {
			const exports = await import(new URL(file, directory).href);
			for (const [name, value] of Object.entries(exports)) {
				for (const [path, procedure] of procedures(value)) {
					const matches = leaves.filter(
						([endpoint, candidate]) =>
							endpoint.endsWith(`/${path}`) &&
							procedureInputSchema(candidate) ===
								procedureInputSchema(procedure) &&
							procedureOutputSchema(candidate) ===
								procedureOutputSchema(procedure),
					);
					expect(
						matches.length,
						`${file}:${name}/${path} is unregistered`,
					).toBeGreaterThan(0);
				}
			}
		}
	});

	it("maps every projected MCP RPC tool to an implemented contract procedure", () => {
		const plan = planToolSchemaSyncProjection(
			{},
			"5eed0020-0000-4000-8000-000000000020",
		);
		expect(Object.keys(plan.toolIds).sort()).toEqual(
			[...plan.endpoints].sort(),
		);
		expect(plan.endpoints).toEqual(
			expect.arrayContaining([
				"skills/listPromotionCandidates",
				"skills/auditToolCoverage",
				"toolSchemaSync/run",
				"workItems/requestPlatformApproval",
				"workItems/create",
				"cognitiveRuntime/getStability",
				"workflows/listRuns",
			]),
		);
		expect(plan.toolIds).toMatchObject({
			"workItems/requestPlatformApproval": "request_work_platform_approval",
			"workflows/listDefinitions": "list_workflow_definitions",
			"workflows/listDefinitionHealth": "list_workflow_definition_health",
		});
		expect(
			plan.endpoints.filter(
				(endpoint) =>
					endpoint.startsWith("tenantBehavioralEvals/") ||
					(endpoint.startsWith("cognitiveRuntime/") &&
						endpoint.includes("ArtifactRelease")),
			),
		).toEqual([]);
		// Overrides are maintained by hand and a stale key can otherwise be
		// silently excluded by the projection candidate filter.
		const options = resolveEffectiveToolSchemaSyncOptions(
			{},
			plan.appId,
			plan.appId,
		);
		const endpoints = new Set([
			...plan.endpoints,
			...Object.keys(options.toolIdOverrides ?? {}),
			...Object.keys(options.kindOverrides ?? {}),
			...Object.keys(options.widgetOverrides ?? {}),
		]);
		expect(
			[...endpoints].filter((endpoint) => !resolveContractEndpoint(endpoint)),
		).toEqual([]);
	});
});

describe("fleet-authority guard coverage", () => {
	it("keeps fleet marketing authority structurally outside tenant Work Items", () => {
		const namesFor = (namespace: string) =>
			inventory
				.filter((entry) => entry.namespace === namespace)
				.map((entry) => entry.name)
				.sort();
		expect(namesFor("fleetMarketing")).toEqual([]);
	});

	it("keeps tenant catalog utilities structurally outside fleet curation", () => {
		const namesFor = (namespace: string) =>
			inventory
				.filter((entry) => entry.namespace === namespace)
				.map((entry) => entry.name)
				.sort();
		const tenantProcedures = [
			"installTenantMcpApp",
			"installTenantMcpApps",
			"previewOpenApiImport",
			"uninstallTenantMcpApp",
		];

		expect(namesFor("tenantCatalog")).toEqual(tenantProcedures);
		expect(
			namesFor("catalog").filter((name) => tenantProcedures.includes(name)),
		).toEqual([]);
	});

	it("matches the live router guard state exactly", () => {
		const namespaces = new Set(inventory.map((entry) => entry.namespace));
		const violations: string[] = [];

		for (const [namespace, policy] of Object.entries(policies)) {
			if (!namespaces.has(namespace)) {
				violations.push(`${namespace}: classified namespace is not served`);
				continue;
			}
			const procedures = inventory.filter(
				(entry) => entry.namespace === namespace,
			);
			const names = new Set(procedures.map((entry) => entry.name));
			const listed =
				policy.guard === "namespace"
					? policy.tenantExceptions
					: policy.commercialProcedures;
			for (const name of listed) {
				if (!names.has(name)) {
					violations.push(`${namespace}.${name}: stale baseline entry`);
				}
			}
			for (const procedure of procedures) {
				const expectGuarded =
					policy.guard === "namespace"
						? !policy.tenantExceptions.includes(procedure.name)
						: policy.commercialProcedures.includes(procedure.name);
				if (procedure.guarded !== expectGuarded) {
					violations.push(
						`${namespace}.${procedure.name}: ${
							expectGuarded
								? "fleet-commercial procedure is missing withFleetAuthority"
								: "tenant-product procedure unexpectedly carries withFleetAuthority"
						}`,
					);
				}
			}
		}

		expect(violations).toEqual([]);
	});

	it("limits the bundled catalog exception to browsing and organization install", () => {
		expect(
			inventory
				.filter((entry) => entry.bundledCatalog)
				.map((entry) => `${entry.namespace}.${entry.name}`)
				.sort(),
		).toEqual([
			"catalog.getBySlug",
			"catalog.getCategories",
			"catalog.installFromCatalog",
			"catalog.list",
		]);
	});

	it("never guards a procedure outside a fleet-commercial namespace", () => {
		const strays = inventory
			.filter((entry) => entry.guarded && !(entry.namespace in policies))
			.map((entry) => `${entry.namespace}.${entry.name}`);
		expect(strays).toEqual([]);
	});
});
