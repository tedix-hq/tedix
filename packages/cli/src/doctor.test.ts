import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { writeWorkspaceCredentials } from "./credential-store";
import { doctorChecks } from "./doctor";
import { parseOptions } from "./options";
import { CLI_VERSION } from "./shared";

let dir: string;
const env = { ...process.env };
const workspace = "example";
const url = "https://example-unified.mcp.tedix.test/mcp";
const options = parseOptions(["-w", workspace, "doctor"]).options;
const inherited = { revision: 0 as const, policy: platformRunnerPolicy };
function reads() {
	return {
		policy: mock(async (_target: unknown) => inherited),
		latest: async () => CLI_VERSION,
		which: () => "/bin/tool",
	};
}
function saveLogin(
	gateway: string | undefined,
	expires = Date.now() / 1000 + 30 * 86400,
) {
	writeWorkspaceCredentials(workspace, {
		loginId: "test-person",
		org: "org_example",
		mcpUrl: gateway,
		accessTokenExpiresAtSeconds: expires,
		oauthTokens: {
			token_type: "Bearer",
			access_token: "test-access",
			refresh_token: "test-refresh",
		},
	});
}
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "tedix-doctor-"));
	process.env.TEDIX_CONFIG_DIR = dir;
});
afterEach(() => {
	for (const key of ["PATH", "TEDIX_CONFIG_DIR", "TEDIX_LANE_AGENT_STORE"]) {
		if (env[key] === undefined) delete process.env[key];
		else process.env[key] = env[key];
	}
	rmSync(dir, { recursive: true, force: true });
});

test("reports a healthy setup using the selected gateway and only its read credential", async () => {
	saveLogin(url);
	writeFileSync(join(dir, "external-agents.json"), "{}");
	const dependencies = reads();
	const result = await doctorChecks(options, dependencies);
	expect(result.map((row) => row.status)).toEqual(Array(6).fill("ok"));
	expect(result.every((row) => row.next.startsWith("tedix "))).toBe(true);
	expect(result[0]?.detail).toContain("test-person · org_example");
	expect(dependencies.policy.mock.calls).toEqual([
		[
			{
				workspace,
				organization: "org_example",
				url,
				headers: { Authorization: "Bearer test-access" },
			},
		],
	]);
	expect(JSON.stringify(result)).not.toContain("test-access");
});

test("partial setup still reports local warnings and a newer release", async () => {
	saveLogin(undefined);
	process.env.PATH = "";
	const dependencies = reads();
	const result = await doctorChecks(options, {
		...dependencies,
		latest: async () => "999.0.0",
	});
	expect(result.map((row) => row.status)).toEqual([
		"fail",
		"warn",
		"warn",
		"warn",
		"warn",
		"warn",
	]);
	expect(dependencies.policy).not.toHaveBeenCalled();
});

test("reports independent failures and measures the selected lane store", async () => {
	saveLogin(url);
	const lane = mkdtempSync(join(dir, "lane-"));
	process.env.TEDIX_LANE_AGENT_STORE = lane;
	const path = join(lane, "external-agents.json");
	writeFileSync(path, "");
	truncateSync(path, 14 * 1024 ** 2);
	const offline = async () => {
		throw new Error("offline");
	};
	const result = await doctorChecks(options, {
		policy: offline,
		latest: offline,
		which: () => null,
	});
	expect(result.map((row) => row.status)).toEqual([
		"ok",
		"ok",
		"fail",
		"fail",
		"fail",
		"fail",
	]);
	truncateSync(path, 4 * 1024 ** 2);
	expect(
		(await doctorChecks(options, reads())).find(
			(row) => row.name === "agent store",
		)?.status,
	).toBe("warn");
	expect(
		(await doctorChecks({ ...options, workspace: "missing" }, reads()))[1]
			?.status,
	).toBe("fail");
});

test("an expired access token never causes login, refresh or any network write through the CLI", async () => {
	const requests: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const url = new URL(request.url);
			requests.push(`${request.method} ${url.pathname}`);
			return Response.json({
				schemaVersion: 1,
				version: CLI_VERSION,
				sourceSha: "a".repeat(40),
				manifestUrl: `${url.origin}/releases/${CLI_VERSION}/manifest.json`,
			});
		},
	});
	try {
		saveLogin(`${server.url.origin}/mcp`, Date.now() / 1000 - 1);
		const entries = readdirSync(dir, { recursive: true }).sort();
		const before = readFileSync(join(dir, "credentials.json"), "utf8");
		const child = Bun.spawn(
			[
				process.execPath,
				join(import.meta.dir, "index.ts"),
				"-w",
				workspace,
				"doctor",
				"--json",
			],
			{
				env: { ...process.env, TEDIX_CLI_BASE_URL: server.url.origin },
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const rows = JSON.parse(await new Response(child.stdout).text());
		expect(rows[0].status).toBe("warn");
		expect(rows[2].status).toBe("warn");
		expect(await child.exited).toBe(
			rows.some((r: { status: string }) => r.status === "fail") ? 1 : 0,
		);
		expect(requests).toEqual(["GET /latest.json"]);
		expect(readdirSync(dir, { recursive: true }).sort()).toEqual(entries);
		expect(readFileSync(join(dir, "credentials.json"), "utf8")).toBe(before);
	} finally {
		server.stop(true);
	}
});
