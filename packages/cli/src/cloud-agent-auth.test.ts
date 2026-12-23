import { expect, mock, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startExternalAgentSession } from "./external-agent-session-start";

test("TEDIX_AGENT_KEY cannot enroll a cloud agent without the owner", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tedix-cloud-auth-"));
	const env = {
		TEDIX_CONFIG_DIR: dir,
		TEDIX_LANE_AGENT_STORE: "",
		TEDIX_AGENT_SESSION: "codex:cloud-test-session",
		TEDIX_ORGANIZATION: "11111111-1111-4111-8111-111111111111",
		TEDIX_EXTERNAL_AGENT: "cloud-test",
		TEDIX_EXTERNAL_AGENT_PRINCIPAL_ID: "33333333-3333-4333-8333-333333333333",
		TEDIX_AGENT_KEY: "bootstrap-secret",
	};
	const savedEnv = Object.keys(env).map(
		(key) => [key, process.env[key]] as const,
	);
	try {
		Object.assign(process.env, env);
		const fetch = mock(async () => new Response(null));
		await expect(
			startExternalAgentSession({
				workspace: "cloud",
				mcpUrl: "https://gateway.example.test/mcp",
				harness: "codex",
				harnessVersion: "1.2.3",
				modelProvider: "example",
				modelId: "test-model",
				modelVersion: "test-version",
				fetch,
			}),
		).rejects.toThrow(/signed-in owner/i);
		expect(fetch).not.toHaveBeenCalled();
		expect(existsSync(join(dir, "external-agents.json"))).toBe(false);
	} finally {
		for (const [key, value] of savedEnv) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(dir, { recursive: true });
	}
});
