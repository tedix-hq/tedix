import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	organizationScopedAttemptStore,
	resolveCliTarget as resolveTarget,
} from "./organization-target";
import { createFileWorkAttemptStore } from "./work-attempt-store";
import { removeWorkspace, writeWorkspaceCredentials } from "./credential-store";
import { parseOptions } from "./options";
import { resolveCliSelectors } from "./organization-target";

const configDir = mkdtempSync(join(tmpdir(), "tedix-org-target-"));
afterAll(() => rmSync(configDir, { recursive: true, force: true }));
const resolveCliTarget: typeof resolveTarget = (
	input,
	options = { configDir },
) => resolveTarget(input, options);

const url = "https://connect.mcp.tedix.dev/mcp";
const token = (selected: unknown) =>
	`x.${Buffer.from(JSON.stringify({ tedixSelectedOrganizations: selected })).toString("base64url")}.x`;
const base = {
	url,
	command: "work",
	environmentOrganization: "",
	workspace: "connect",
	accessToken: token(["org_tedix"]),
};

describe("CLI organization target", () => {
	test("flags select the same profile and organization before authentication", () => {
		const env = {
			TEDIX_WORKSPACE: " env-profile ",
			TEDIX_ORGANIZATION: " env-org ",
		};
		expect(resolveCliSelectors({}, { configDir, env })).toEqual({
			workspace: "env-profile",
			organization: "env-org",
		});
		expect(
			resolveCliSelectors(
				{ workspace: " flag-profile ", organization: " flag-org " },
				{ configDir, env },
			),
		).toEqual({
			workspace: "flag-profile",
			organization: "flag-org",
		});
	});

	test("a wrong saved organization and a missing selection use the same error", () => {
		for (const target of [
			{ ...base, accessToken: undefined },
			{ ...base, localBinding: "selected" as const, organization: "org_other" },
			{
				...base,
				url: "https://example-unified.mcp.tedix.dev/mcp",
				organization: "org_other",
				tenantOrganization: "org_example",
			},
		]) {
			expect(() => resolveCliTarget(target)).toThrow(
				"Could not select a Tedix organization for this workspace.",
			);
		}
	});

	test("routes explicit organizations without token selection claims", () => {
		for (const accessToken of [undefined, "opaque-bearer", token(undefined)]) {
			for (const target of [
				{ organization: "org_example" },
				{ environmentOrganization: " org_example " },
			]) {
				expect(resolveCliTarget({ ...base, accessToken, ...target })).toEqual({
					headers: { "X-Tedix-Organization": "org_example" },
					workspace: JSON.stringify(["connect", "org_example"]),
					organization: "org_example",
				});
			}
		}
	});
	test("missing token selection explains how to supply a routing target", () => {
		expect(() =>
			resolveCliTarget({ ...base, accessToken: "opaque-bearer" }),
		).toThrow("--organization <id-or-slug> (TEDIX_ORGANIZATION)");
	});
	test("ambiguity lists every selected ID and the exact flag to add", () => {
		expect(() =>
			resolveCliTarget({
				...base,
				accessToken: token(["org_example", "org_customer"]),
			}),
		).toThrow(
			"Selectable organizations:\n  --organization org_example\n  --organization org_customer",
		);
	});
	test("uses the saved default only for its workspace and current selection", () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-org-default-"));
		try {
			writeFileSync(
				join(configDir, "agent-contexts.json"),
				JSON.stringify({
					version: 1,
					repositories: [],
					defaultOrganization: {
						workspace: "connect",
						organization: "org_customer",
					},
				}),
			);
			const input = {
				...base,
				accessToken: token(["org_example", "org_customer"]),
			};
			expect(resolveCliTarget(input, { configDir })).toMatchObject({
				organization: "org_customer",
				headers: { "X-Tedix-Organization": "org_customer" },
				workspace: JSON.stringify(["connect", "org_customer"]),
			});
			expect(
				resolveCliTarget({ ...input, organization: "example" }, { configDir })
					.organization,
			).toBe("example");
			expect(
				resolveCliTarget(
					{ ...input, environmentOrganization: "example" },
					{ configDir },
				).organization,
			).toBe("example");
			for (const invalid of [
				{ ...input, workspace: "another" },
				{ ...input, accessToken: token(["org_example", "org_other"]) },
			])
				expect(() => resolveCliTarget(invalid, { configDir })).toThrow(
					"Several organizations",
				);
			for (const command of ["code", "mcp"]) {
				expect(resolveCliTarget({ ...input, command }, { configDir })).toEqual({
					headers: {},
					workspace: "connect",
				});
			}
			expect(
				resolveCliTarget({ ...input, externalAgent: true }, { configDir }),
			).toEqual({ headers: {}, workspace: "connect" });
		} finally {
			rmSync(configDir, { recursive: true, force: true });
		}
	});
	test("parses explicit target and auto-resolves a sole selected org", () => {
		expect(
			parseOptions(["work", "list", "--organization", "tedix"]).options
				.organization,
		).toBe("tedix");
		expect(resolveCliTarget(base).headers).toEqual({
			"X-Tedix-Organization": "org_tedix",
		});
		expect(
			resolveCliTarget({
				...base,
				organization: "sample",
				accessToken: token(["org_tedix", "org_sample"]),
			}).headers,
		).toEqual({ "X-Tedix-Organization": "sample" });
	});
	test("fails before ordinary operations with missing or ambiguous selection", () => {
		for (const selected of [
			undefined,
			[],
			["org_tedix", "org_sample"],
			["org_tedix", "org_tedix"],
			[42],
		]) {
			expect(() =>
				resolveCliTarget({ ...base, accessToken: token(selected) }),
			).toThrow();
		}
	});
	test("a skipped-consent sign-in routes with the organizations saved for its consent", () => {
		const inherited = (claims: Record<string, unknown>) =>
			`x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x`;
		const skipped = inherited({ dci: "consent-1", sub: "user-1" });
		expect(() => resolveCliTarget({ ...base, accessToken: skipped })).toThrow(
			"no valid organization selection",
		);
		writeWorkspaceCredentials(
			"connect",
			{
				loginId: "user-1",
				mcpUrl: url,
				connectSelection: {
					consentId: "consent-1",
					subject: "user-1",
					organizations: ["org_tedix"],
				},
			},
			{ configDir },
		);
		expect(resolveCliTarget({ ...base, accessToken: skipped }).headers).toEqual(
			{ "X-Tedix-Organization": "org_tedix" },
		);
		// Another consent, another person, or a token with one Tedix claim
		// never borrows that list.
		for (const claims of [
			{ dci: "consent-2", sub: "user-1" },
			{ dci: "consent-1", sub: "user-2" },
			{ dci: "consent-1", sub: "user-1", tedixConsentRevision: "r1" },
		])
			expect(() =>
				resolveCliTarget({ ...base, accessToken: inherited(claims) }),
			).toThrow();
		removeWorkspace("connect", { configDir });
	});
	test("preserves raw Code Mode and direct tenant profiles", () => {
		expect(
			resolveCliTarget({
				...base,
				command: "code",
				accessToken: undefined,
			}),
		).toEqual({ headers: {}, workspace: "connect" });
		expect(
			resolveCliTarget({
				...base,
				url: "https://tedix-unified.mcp.tedix.dev/mcp",
			}),
		).toEqual({ headers: {}, workspace: "connect" });
		expect(() =>
			resolveCliTarget({
				...base,
				url: "https://tedix-unified.mcp.tedix.dev/mcp",
				organization: "tedix",
			}),
		).toThrow();
	});
	test("terminal organization targets Connect commands and code; explicit target wins", () => {
		const defaults = {
			...base,
			accessToken: token(["org_tedix", "org_sample"]),
			environmentOrganization: " sample ",
		};
		expect(resolveCliTarget(defaults).organization).toBe("sample");
		expect(resolveCliTarget({ ...defaults, command: "code" }).headers).toEqual({
			"X-Tedix-Organization": "sample",
		});
		expect(
			resolveCliTarget({ ...defaults, organization: "tedix" }).organization,
		).toBe("tedix");
		expect(
			resolveCliTarget({
				...defaults,
				url: "https://tedix-unified.mcp.tedix.dev/mcp",
			}),
		).toEqual({ headers: {}, workspace: "connect" });
	});
	test("a shared profile cannot load another organization's Work Attempt", () => {
		const store = createFileWorkAttemptStore({
			configDir: mkdtempSync(join(tmpdir(), "tedix-org-fence-")),
		});
		const key = {
			workspace: resolveCliTarget(base).workspace,
			actor: "credential",
			agentSession: "session",
			workItemId: "work",
		};
		const scopedStore = organizationScopedAttemptStore(store, key.workspace);
		scopedStore.set({ ...key, workspace: "connect" }, "attempt");
		expect(
			store.get({
				...key,
				workspace: resolveCliTarget({
					...base,
					accessToken: token(["org_sample"]),
				}).workspace,
			}),
		).toBeNull();
		expect(store.get(key)).toBe("attempt");
	});
});
