import { afterEach, describe, expect, it } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { organizationOpencodeSetupSchema } from "@tedix/api-contract/schemas/runner-providers";
import { writeWorkspaceCredentials } from "./credential-store";
import {
	opencodeAuthFile,
	syncOpencodeOrganizationSetup,
} from "./opencode-config";
import { TEDIX_CONNECT_MCP_URL } from "./oauth-scope-selection";
import { runnerPolicyReadArgs } from "./runner-policy-client";
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

describe("setupOpencode", () => {
	it("syncs organization providers and vault secret references while rejecting raw credentials in policy", () => {
		expect(() =>
			organizationOpencodeSetupSchema.parse({
				providers: {
					azure: { options: { apiKey: "literal-value-rejected" } },
				},
			}),
		).toThrow();
		expect(() =>
			organizationOpencodeSetupSchema.parse({
				secretRefs: {
					azure: { apiKeyRef: "plain-text-not-a-vault-ref" },
				},
			}),
		).toThrow();

		const root = mkdtempSync(join(tmpdir(), "tedix-opencode-sync-"));
		roots.push(root);
		const env = {
			XDG_CONFIG_HOME: join(root, "config"),
			XDG_DATA_HOME: join(root, "data"),
			TEDIX_CONFIG_DIR: join(root, "tedix"),
			PATH: "",
		} as NodeJS.ProcessEnv;
		const directory = join(env.XDG_CONFIG_HOME!, "opencode");
		mkdirSync(directory, { recursive: true });
		writeFileSync(
			join(directory, "opencode.jsonc"),
			'{\n  // keep comment\n  "model": "example/alpha"\n}\n',
		);

		const setup = organizationOpencodeSetupSchema.parse({
			providers: {
				azure: {
					options: { resourceName: "fictional-resource" },
					models: {
						"fictional-fast": {
							name: "Fictional Fast",
							reasoning: true,
						},
					},
				},
			},
			secretRefs: {
				azure: {
					apiKeyRef: "op://Shared/ExampleAzure/credential",
				},
			},
		});

		const synced = syncOpencodeOrganizationSetup(
			setup,
			env,
			(ref) => `resolved:${ref}`,
		);
		expect(synced).toEqual({
			providersUpdated: ["azure"],
			credentialsSynced: ["azure"],
		});

		const configText = readFileSync(join(directory, "opencode.jsonc"), "utf8");
		expect(configText).toContain("// keep comment");
		expect(configText).toContain('"fictional-resource"');
		const authPath = opencodeAuthFile(env);
		expect(JSON.parse(readFileSync(authPath, "utf8"))).toEqual({
			azure: {
				type: "api",
				key: "resolved:op://Shared/ExampleAzure/credential",
			},
		});
		expect(statSync(authPath).mode & 0o777).toBe(0o600);

		writeWorkspaceCredentials(
			"connect",
			{ loginId: "user-1", mcpUrl: TEDIX_CONNECT_MCP_URL },
			{ configDir: env.TEDIX_CONFIG_DIR },
		);
		writeWorkspaceCredentials(
			"example",
			{
				loginId: "user-1",
				org: "org_example",
				mcpUrl: "https://example-unified.mcp.tedix.dev/mcp",
			},
			{ configDir: env.TEDIX_CONFIG_DIR },
		);
		expect(
			runnerPolicyReadArgs(
				{ workspace: "connect", organization: "org_other" },
				env,
			),
		).toEqual([
			"--workspace",
			"connect",
			"--organization",
			"org_other",
			"work",
			"runner-policy-get",
			"--json",
		]);
		expect(
			runnerPolicyReadArgs(
				{ workspace: "example", organization: "org_example" },
				env,
			),
		).toEqual([
			"--workspace",
			"example",
			"work",
			"runner-policy-get",
			"--json",
		]);
		expect(
			runnerPolicyReadArgs(
				{ workspace: "example", organization: "org_example" },
				{ ...env, TEDIX_EXTERNAL_AGENT: "codex-local-fixture" },
			),
		).toEqual([
			"--workspace",
			"example",
			"--organization",
			"org_example",
			"work",
			"runner-policy-get",
			"--json",
		]);
	});
});
