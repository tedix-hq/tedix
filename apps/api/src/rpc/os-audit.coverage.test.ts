import { readFileSync } from "node:fs";
import { organizationPurposeContract } from "@tedix/api-contract/contracts/organization-purpose";
import { organizationsContract } from "@tedix/api-contract/contracts/organizations";
import { osApprovalRulesContract } from "@tedix/api-contract/contracts/os-approval-rules";
import { osComputeContract } from "@tedix/api-contract/contracts/os-compute";
import { osSharesContract } from "@tedix/api-contract/contracts/os-shares";
import { osTenantContract } from "@tedix/api-contract/contracts/os-tenant";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { roleTemplatesContract } from "@tedix/api-contract/contracts/role-templates";
import {
	appSecretsContract,
	organizationSecretsContract,
} from "@tedix/api-contract/contracts/secrets";
import { webPushContract } from "@tedix/api-contract/contracts/web-push";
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
import {
	APP_SECRETS_AUDIT,
	ORGANIZATION_PURPOSE_AUDIT,
	ORGANIZATION_SECRETS_AUDIT,
	ORGANIZATION_SETTINGS_AUDIT,
	ROLE_TEMPLATES_AUDIT,
	SETTINGS_AUDIT_NON_EMITTING,
	WEB_PUSH_AUDIT,
} from "./settings-audit";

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
const API_KEY_HANDLER_FILES = [
	"organizations-api-keys",
	"organizations-api-keys-reads",
];
const SETTINGS_ORGANIZATION_FILES = [
	"organization-domains",
	"organization-residency",
	"organizations-mcp-authorizations",
	"organizations-mcp-sign-ins",
	"organizations-sso",
];
const ORGANIZATION_PROCEDURE_REFERENCE =
	/\b(auditedApiKeysOs|authedOrganizationsOs|organizationsOs|organizationsContract|organizationMcpGrantProcedures|authed|os)\.(\w+)/g;

function readRouterSource(file: string): string {
	return readFileSync(new URL(`./routers/${file}.ts`, import.meta.url), "utf8");
}

const settingsOrganizationSources = SETTINGS_ORGANIZATION_FILES.map(
	(file) => [file, readRouterSource(file)] as const,
);
const apiKeyHandlerSources = API_KEY_HANDLER_FILES.map(
	(file) => [file, readRouterSource(file)] as const,
);
const settingsOrganizationLeaves = Object.fromEntries(
	[
		...settingsOrganizationSources.map(([, source]) => source),
		...apiKeyHandlerSources.map(([, source]) => source),
		// This lean router has no audit middleware; its procedures need exemptions.
		readRouterSource("verify-human-mcp-grant"),
	].flatMap((source) =>
		Array.from(
			source.matchAll(ORGANIZATION_PROCEDURE_REFERENCE),
			([, , name]) => name as keyof typeof organizationsContract,
		)
			.filter((name) => Object.hasOwn(organizationsContract, name))
			.map((name) => [name, organizationsContract[name]]),
	),
);
const NON_EMITTING = {
	...OS_AUDIT_NON_EMITTING,
	...SETTINGS_AUDIT_NON_EMITTING,
};

const DOMAINS: Record<
	string,
	{ leaves: Record<string, string>; registry: OsAuditRegistry }
> = Object.fromEntries(
	Object.entries({
		organizations: [settingsOrganizationLeaves, ORGANIZATION_SETTINGS_AUDIT],
		organizationPurpose: [
			organizationPurposeContract,
			ORGANIZATION_PURPOSE_AUDIT,
		],
		organizationSecrets: [
			organizationSecretsContract,
			ORGANIZATION_SECRETS_AUDIT,
		],
		appSecrets: [appSecretsContract, APP_SECRETS_AUDIT],
		roleTemplates: [roleTemplatesContract, ROLE_TEMPLATES_AUDIT],
		webPush: [webPushContract, WEB_PUSH_AUDIT],
		osWorkspaces: [osWorkspacesContract, OS_WORKSPACES_AUDIT],
		osShares: [osSharesContract, OS_SHARES_AUDIT],
		osApprovalRules: [osApprovalRulesContract, OS_APPROVAL_RULES_AUDIT],
		osCompute: [osComputeContract, {}],
		osTenant: [osTenantContract, OS_TENANT_AUDIT],
	} satisfies Record<
		string,
		readonly [contract: unknown, registry: OsAuditRegistry]
	>).map(([name, [contract, registry]]) => [
		name,
		{ leaves: contractLeaves(contract), registry },
	]),
);

const READ_METHODS = new Set(["GET", "HEAD"]);

describe("Tedix OS audit coverage", () => {
	it("keeps settings builders wired to their registry", () => {
		const otherRouters = [
			["organizations-api-keys-base", "ORGANIZATION_SETTINGS_AUDIT"],
			["organization-purpose", "ORGANIZATION_PURPOSE_AUDIT"],
			["organization-secrets", "ORGANIZATION_SECRETS_AUDIT"],
			["app-secrets", "APP_SECRETS_AUDIT"],
			["role-templates", "ROLE_TEMPLATES_AUDIT"],
			["web-push", "WEB_PUSH_AUDIT"],
			["os-tenant", "OS_TENANT_AUDIT"],
		] as const;
		for (const [file, source, registry] of [
			...settingsOrganizationSources.map(
				([file, source]) =>
					[file, source, "ORGANIZATION_SETTINGS_AUDIT"] as const,
			),
			...otherRouters.map(
				([file, registry]) => [file, readRouterSource(file), registry] as const,
			),
		]) {
			const contract = registry === "OS_TENANT_AUDIT" ? "" : ",\\w+Contract,?";
			expect(source.replace(/\s/g, ""), file).toMatch(
				new RegExp(`\\.use\\(osAudit\\(${registry}${contract}\\),?\\)`),
			);
		}
		for (const [file, source] of apiKeyHandlerSources) {
			expect(source, file).toMatch(
				/import\s*\{\s*auditedApiKeysOs\s*,?\s*\}\s*from\s*"\.\/organizations-api-keys-base"/,
			);
			for (const [, builder, name] of source.matchAll(
				ORGANIZATION_PROCEDURE_REFERENCE,
			)) {
				if (Object.hasOwn(organizationsContract, name!)) {
					expect(builder, `${file}.${name}`).toBe("auditedApiKeysOs");
				}
			}
		}
	});

	it("forces every mutating verb to be registered or explicitly excused", () => {
		const undecided: string[] = [];
		for (const [domain, { leaves, registry }] of Object.entries(DOMAINS)) {
			for (const [path, method] of Object.entries(leaves)) {
				const qualified = `${domain}.${path}`;
				if (READ_METHODS.has(method) || NON_EMITTING[qualified] !== undefined)
					continue;
				if (lookupOsAuditSpecs(registry, path.split(".")).length === 0) {
					undecided.push(`${qualified} (${method})`);
				}
			}
		}
		expect(undecided).toEqual([]);
	});

	it("requires an explicit opt-in for audited GETs and rejects other audited reads", () => {
		for (const [domain, { leaves, registry }] of Object.entries(DOMAINS)) {
			for (const key of Object.keys(registry)) {
				const method = leaves[key];
				expect(method, `${domain}.${key} names no contract leaf`).toBeDefined();
				for (const spec of lookupOsAuditSpecs(registry, key.split("."))) {
					expect(
						spec.auditOnGet === true
							? method === "GET"
							: !READ_METHODS.has(method!),
						`${domain}.${key} has an audit registration incompatible with ${method}`,
					).toBe(true);
				}
			}
		}
	});

	it("keeps the non-emitting allowlist honest", () => {
		for (const [qualified, reason] of Object.entries(NON_EMITTING)) {
			const [name, ...path] = qualified.split(".");
			const domain = DOMAINS[name!];
			expect(domain?.leaves[path.join(".")], qualified).toBeDefined();
			expect(reason.trim(), qualified).not.toBe("");
			expect(
				lookupOsAuditSpecs(domain!.registry, path),
				`${qualified} is both audited and excused`,
			).toHaveLength(0);
		}
	});

	it("matches a namespaced path and a bare router-client path identically", () => {
		expect(
			lookupOsAuditSpecs(OS_WORKSPACES_AUDIT, [
				"osWorkspaces",
				"workspaces",
				"create",
			]),
		).toEqual(
			lookupOsAuditSpecs(OS_WORKSPACES_AUDIT, ["workspaces", "create"]),
		);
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

		expect(spec?.resourceType).toBe("work_item");
		expect(spec?.resourceId(frame)).toBe(frame.output.workItemId);
		expect(spec?.metadata?.(frame)).toEqual({
			workspaceId: "workspace-1",
			workspaceResourceId: "resource-1",
			projectId: "project-1",
			tediId: "tedi-1",
		});
	});

	it("returns no approval-rule audit targets for an empty sweep", () => {
		const [spec] = lookupOsAuditSpecs(OS_APPROVAL_RULES_AUDIT, ["apply"]);
		expect(
			spec?.resourceId({ input: {}, output: { resolved: 0, ruleMatches: [] } }),
		).toEqual([]);
	});
});
