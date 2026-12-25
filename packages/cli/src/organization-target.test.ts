import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	organizationScopedAttemptStore,
	resolveCliTarget as resolveTarget,
} from "./organization-target";
import { writeWorkspaceCredentials } from "./credential-store";
import { createFileWorkAttemptStore } from "./work-attempt-store";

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

	test("a direct sign-in reads its own organization and refuses another", () => {
		const jwt = (claims: object) =>
			`x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x`;
		const direct = {
			url: "https://acme-unified.mcp.tedix.dev/mcp",
			command: "work",
			environmentOrganization: "",
			workspace: "acme",
		};
		writeWorkspaceCredentials(
			"acme",
			{ loginId: "user-1", mcpUrl: direct.url, org: "org_acme" },
			{ configDir },
		);
		// The token names the tenant; without one, the verified saved sign-in does.
		for (const accessToken of [jwt({ dct: "org_acme" }), undefined]) {
			const target = { ...direct, accessToken };
			for (const organization of [undefined, "org_acme"])
				expect(resolveCliTarget({ ...target, organization })).toEqual({
					headers: {},
					workspace: "acme",
					organization: "org_acme",
				});
			expect(() =>
				resolveCliTarget({ ...target, organization: "org_other" }),
			).toThrow("signed in to org_acme");
		}
		// A sign-in saved for one gateway says nothing about another.
		expect(() =>
			resolveCliTarget({
				...direct,
				url: "https://other-unified.mcp.tedix.dev/mcp",
				organization: "org_acme",
			}),
		).toThrow("does not match");
	});
});
