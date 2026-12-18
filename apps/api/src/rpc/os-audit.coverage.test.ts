import { readFileSync } from "node:fs";
import { organizationPurposeContract } from "@tedix/api-contract/contracts/organization-purpose";
import { organizationsContract } from "@tedix/api-contract/contracts/organizations";
import {
	appSecretsContract,
	organizationSecretsContract,
} from "@tedix/api-contract/contracts/secrets";
import { roleTemplatesContract } from "@tedix/api-contract/contracts/role-templates";
import { webPushContract } from "@tedix/api-contract/contracts/web-push";
import {
	APP_SECRETS_AUDIT,
	ORGANIZATION_PURPOSE_AUDIT,
	ORGANIZATION_SECRETS_AUDIT,
	ORGANIZATION_SETTINGS_AUDIT,
	ROLE_TEMPLATES_AUDIT,
	WEB_PUSH_AUDIT,
	SETTINGS_AUDIT_NON_EMITTING,
} from "./settings-audit";
/**
 * The gate that makes "a Tedix OS verb shipped without audit" impossible.
 *
 * The original defect was not a bug in one handler — it was that emission was
 * optional, so five routers shipped with zero audit calls and every test still
 * passed. This walks the OS contracts themselves and forces a decision per
 * mutating verb: registered in an `os-audit-*.ts` registry, or named in
 * `OS_AUDIT_NON_EMITTING` with a reason. A sensitive GET requires an
 * explicit opt-in in its registry.
 */

import { osApprovalRulesContract } from "@tedix/api-contract/contracts/os-approval-rules";
import { osComputeContract } from "@tedix/api-contract/contracts/os-compute";
import { osSharesContract } from "@tedix/api-contract/contracts/os-shares";
import { osTenantContract } from "@tedix/api-contract/contracts/os-tenant";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { describe, expect, it } from "vite-plus/test";
import { OS_APPROVAL_RULES_AUDIT } from "./os-audit-approval-rules";
import { OS_AUDIT_NON_EMITTING } from "./os-audit-non-emitting";
import { OS_SHARES_AUDIT } from "./os-audit-shares";
import { OS_TENANT_AUDIT } from "./os-audit-tenant";
import { OS_WORKSPACES_AUDIT } from "./os-audit-workspaces";
import {
	lookupOsAuditSpecs,
	type OsAuditRegistry,
	procedureMethod,
} from "./os-audit";

/** Every contract leaf as `dotted.path` -> declared HTTP method. */
function contractLeaves(
	node: unknown,
	prefix: string[] = [],
	found: Record<string, string> = {},
): Record<string, string> {
	if (typeof node !== "object" || node === null) return found;
	const method = procedureMethod(node);
	if ("~orpc" in node) {
		found[prefix.join(".")] = method ?? "UNDECLARED";
		return found;
	}
	for (const [key, child] of Object.entries(node)) {
		if (key.startsWith("~")) continue;
		contractLeaves(child, [...prefix, key], found);
	}
	return found;
}

// Discover procedures from the scoped implementation files, rather than a
// second hand-maintained list of their verbs. A new procedure must be decided.
const SETTINGS_ORGANIZATION_FILES = [
	"organizations-api-keys",
	"organization-domains",
	"organization-residency",
	"organizations-mcp-authorizations",
	"organizations-sso",
];
// Lean entry points with no audit middleware; every verb must be excused.
const UNAUDITED_ORGANIZATION_FILES = ["verify-human-mcp-grant"];
const settingsOrganizationLeaves = Object.fromEntries(
	[...SETTINGS_ORGANIZATION_FILES, ...UNAUDITED_ORGANIZATION_FILES].flatMap(
		(file) => {
		const source = readFileSync(
			new URL(`./routers/${file}.ts`, import.meta.url),
			"utf8",
		);
		return [
			...source.matchAll(
				/(?:authedOrganizationsOs|organizationsOs|organizationsContract|authed|os)\.(\w+)/g,
			),
		]
			.filter((match) => match[1] !== "use")
			.map((match) => [
				match[1]!,
				organizationsContract[match[1]! as keyof typeof organizationsContract],
			]);
		},
	),
);
const NON_EMITTING = {
	...OS_AUDIT_NON_EMITTING,
	...SETTINGS_AUDIT_NON_EMITTING,
};

const DOMAINS: {
	name: string;
	contract: unknown;
	registry: OsAuditRegistry;
}[] = [
	{
		name: "organizations",
		contract: settingsOrganizationLeaves,
		registry: ORGANIZATION_SETTINGS_AUDIT,
	},
	{
		name: "organizationPurpose",
		contract: organizationPurposeContract,
		registry: ORGANIZATION_PURPOSE_AUDIT,
	},
	{
		name: "organizationSecrets",
		contract: organizationSecretsContract,
		registry: ORGANIZATION_SECRETS_AUDIT,
	},
	{
		name: "appSecrets",
		contract: appSecretsContract,
		registry: APP_SECRETS_AUDIT,
	},
	{
		name: "roleTemplates",
		contract: roleTemplatesContract,
		registry: ROLE_TEMPLATES_AUDIT,
	},
	{ name: "webPush", contract: webPushContract, registry: WEB_PUSH_AUDIT },
	{
		name: "osWorkspaces",
		contract: osWorkspacesContract,
		registry: OS_WORKSPACES_AUDIT,
	},
	{ name: "osShares", contract: osSharesContract, registry: OS_SHARES_AUDIT },
	{
		name: "osApprovalRules",
		contract: osApprovalRulesContract,
		registry: OS_APPROVAL_RULES_AUDIT,
	},
	// Include internal routers too: routing lookups are excused explicitly,
	// while Session creation has a lifecycle audit registration.
	{ name: "osCompute", contract: osComputeContract, registry: {} },
	{ name: "osTenant", contract: osTenantContract, registry: OS_TENANT_AUDIT },
];

const READ_METHODS = new Set(["GET", "HEAD"]);

function missingDecisions(domain: (typeof DOMAINS)[number]): string[] {
	return Object.entries(contractLeaves(domain.contract)).flatMap(
		([path, method]) => {
			if (READ_METHODS.has(method)) return [];
			const qualified = `${domain.name}.${path}`;
			return lookupOsAuditSpecs(domain.registry, path.split(".")).length ===
				0 && NON_EMITTING[qualified] === undefined
				? [`${qualified} (${method})`]
				: [];
		},
	);
}

describe("Tedix OS audit coverage", () => {
	it("keeps settings builders wired to their registry", () => {
		for (const [file, registry] of [
			...SETTINGS_ORGANIZATION_FILES.map((file) => [
				file,
				"ORGANIZATION_SETTINGS_AUDIT",
			]),
			["organization-purpose", "ORGANIZATION_PURPOSE_AUDIT"],
			["organization-secrets", "ORGANIZATION_SECRETS_AUDIT"],
			["app-secrets", "APP_SECRETS_AUDIT"],
			["role-templates", "ROLE_TEMPLATES_AUDIT"],
			["web-push", "WEB_PUSH_AUDIT"],
			["os-tenant", "OS_TENANT_AUDIT"],
		]) {
			const source = readFileSync(
				new URL(`./routers/${file}.ts`, import.meta.url),
				"utf8",
			).replace(/\s/g, "");
			expect(source, file).toMatch(
				new RegExp(`\\.use\\(osAudit\\(${registry}\\),?\\)`),
			);
		}
	});
	it("rejects a newly added settings mutation without an audit decision", () => {
		const domain = {
			name: "roleTemplates",
			registry: ROLE_TEMPLATES_AUDIT,
			contract: {
				...roleTemplatesContract,
				newSetting: { "~orpc": { meta: { "~openapi": { method: "PUT" } } } },
			},
		};
		expect(missingDecisions(domain)).toEqual([
			"roleTemplates.newSetting (PUT)",
		]);
		domain.contract.newSetting["~orpc"].meta["~openapi"].method = "";
		expect(missingDecisions(domain)).toHaveLength(1);
	});

	it("forces every mutating verb to be registered or explicitly excused", () => {
		const undecided = DOMAINS.flatMap(missingDecisions);
		expect(undecided).toEqual([]);
	});

	it("requires an explicit opt-in for audited GETs and rejects other audited reads", () => {
		for (const domain of DOMAINS) {
			const leaves = contractLeaves(domain.contract);
			for (const key of Object.keys(domain.registry)) {
				const method = leaves[key];
				expect(
					method,
					`${domain.name}.${key} names no contract leaf`,
				).toBeDefined();
				for (const spec of lookupOsAuditSpecs(
					domain.registry,
					key.split("."),
				)) {
					expect(
						spec.auditOnGet === true
							? method === "GET"
							: !READ_METHODS.has(method!),
						`${domain.name}.${key} has an audit registration incompatible with ${method}`,
					).toBe(true);
				}
			}
		}
	});

	it("keeps the non-emitting allowlist honest", () => {
		const known = new Set(
			DOMAINS.flatMap((domain) =>
				Object.keys(contractLeaves(domain.contract)).map(
					(path) => `${domain.name}.${path}`,
				),
			),
		);
		for (const [path, reason] of Object.entries(NON_EMITTING)) {
			expect(known.has(path), `${path} is not an OS contract leaf`).toBe(true);
			expect(reason.length).toBeGreaterThan(8);
			// An excused verb must not also be registered.
			for (const domain of DOMAINS.filter((domain) =>
				path.startsWith(`${domain.name}.`),
			)) {
				expect(
					lookupOsAuditSpecs(domain.registry, path.split(".")).length,
				).toBe(0);
			}
		}
	});

	it("covers every scoped lifecycle verb", () => {
		const required = [
			"workspaces.create",
			"workspaces.update",
			"workspaces.archive",
			"workspaces.restore",
			"workspaces.decideBlueprintUpgrade",
			"resources.startRepositoryWork",
			"gadgets.create",
			"gadgets.revise",
			"gadgets.archive",
			"gadgets.rename",
			"gadgets.delete",
			"outputs.create",
			"outputs.revise",
			"outputs.rename",
			"outputs.archive",
			"outputs.restore",
			"outputs.patchDocument",
			"outputs.setSheetRange",
			"blueprints.create",
			"blueprints.revise",
			"blueprints.publish",
			"blueprints.setVisibility",
			"blueprints.setFeatured",
			"blueprints.instantiate",
			"blueprints.instantiateFromGallery",
			"blueprints.import",
			"collaboration.create",
			"collaboration.accept",
			"collaboration.reject",
			"collaboration.merge",
		];
		for (const path of required) {
			expect(
				lookupOsAuditSpecs(OS_WORKSPACES_AUDIT, path.split(".")).length,
				path,
			).toBeGreaterThan(0);
		}
		for (const path of ["shares.create", "shares.restrict", "shares.revoke"]) {
			expect(
				lookupOsAuditSpecs(OS_SHARES_AUDIT, path.split(".")).length,
				path,
			).toBeGreaterThan(0);
		}
		for (const path of ["create", "setEnabled", "apply"]) {
			expect(
				lookupOsAuditSpecs(OS_APPROVAL_RULES_AUDIT, [path]).length,
				path,
			).toBeGreaterThan(0);
		}
	});

	it("matches a namespaced path and a bare router-client path identically", () => {
		expect(
			lookupOsAuditSpecs(OS_WORKSPACES_AUDIT, [
				"osWorkspaces",
				"workspaces",
				"create",
			])[0]?.action,
		).toBe("os.workspace.created");
		expect(
			lookupOsAuditSpecs(OS_WORKSPACES_AUDIT, ["workspaces", "create"])[0]
				?.action,
		).toBe("os.workspace.created");
		expect(lookupOsAuditSpecs(OS_WORKSPACES_AUDIT, [])).toEqual([]);
	});

	it("audits repository preparation against its canonical Work Item without prompt content", () => {
		const [spec] = lookupOsAuditSpecs(OS_WORKSPACES_AUDIT, [
			"resources",
			"startRepositoryWork",
		]);
		const frame = {
			input: {
				workspaceId: "workspace-1",
				resourceId: "resource-1",
				projectId: "project-1",
				tediId: "tedi-1",
				task: "sensitive task text",
				outcome: "sensitive outcome text",
			},
			output: { workItemId: "work-item-1" },
		};

		expect(spec).toMatchObject({
			action: "os.workspace_repository_work.prepared",
			resourceType: "work_item",
		});
		expect(spec?.resourceId(frame)).toBe("work-item-1");
		expect(spec?.metadata?.(frame)).toEqual({
			workspaceId: "workspace-1",
			workspaceResourceId: "resource-1",
			projectId: "project-1",
			tediId: "tedi-1",
		});
		expect(JSON.stringify(spec?.metadata?.(frame))).not.toContain("sensitive");
	});

	it("emits one approval-rule row per matched rule and none for an empty sweep", () => {
		const [spec] = lookupOsAuditSpecs(OS_APPROVAL_RULES_AUDIT, ["apply"]);
		expect(spec?.action).toBe("os.approval_rule.applied");
		expect(
			spec?.resourceId({
				input: {},
				output: {
					resolved: 3,
					ruleMatches: [
						{ approvalId: "a1", ruleId: "rule-1" },
						{ approvalId: "a2", ruleId: "rule-1" },
						{ approvalId: "a3", ruleId: "rule-2" },
					],
				},
			}),
		).toEqual(["rule-1", "rule-2"]);
		expect(
			spec?.resourceId({ input: {}, output: { resolved: 0, ruleMatches: [] } }),
		).toEqual([]);
	});
});
