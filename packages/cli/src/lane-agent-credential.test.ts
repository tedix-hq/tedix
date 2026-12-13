import { afterEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	resolveExternalAgentAuth,
	writeLaneExternalAgentCredential,
} from "./external-agent-credentials";
import {
	readExternalAgentProfile,
	writeExternalAgentCredential,
	writeExternalAgentProfile,
} from "./external-agent-store";

const dirs: string[] = [];
const saved = {
	config: process.env.TEDIX_CONFIG_DIR,
	lane: process.env.TEDIX_LANE_AGENT_STORE,
	session: process.env.TEDIX_AGENT_SESSION,
	external: process.env.TEDIX_EXTERNAL_AGENT,
};

afterEach(() => {
	for (const [key, value] of [
		["TEDIX_CONFIG_DIR", saved.config],
		["TEDIX_LANE_AGENT_STORE", saved.lane],
		["TEDIX_AGENT_SESSION", saved.session],
		["TEDIX_EXTERNAL_AGENT", saved.external],
	] as const)
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	for (const dir of dirs.splice(0)) {
		chmodSync(dir, 0o700);
		rmSync(dir, { recursive: true, force: true });
	}
});

const sessionKey = "devin:lane-session-1";
const profile = {
	organizationId: "org-id",
	principalId: "principal-id",
	key: "devin-local-ada",
	displayName: "Ada Devin",
	aihClient: {
		clientId: "host-client",
		clientSecret: "sk_host_secret_never_in_lane",
		tokenUrl: "https://auth.example.test/token",
		resource: "https://tedix-unified.mcp.tedix.dev/mcp",
	},
	scopes: ["mcp:work.read"],
	mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
	createdAt: "2026-11-14T00:00:00.000Z",
	sessions: {
		[sessionKey]: {
			id: "session-id",
			externalSessionKey: sessionKey,
			harness: "devin",
			harnessVersion: "1.0.0",
			modelProvider: "devin",
			modelId: "swe-1.5",
			modelVersion: "unpinned",
			startedAt: new Date().toISOString(),
		},
	},
};

function temp() {
	const dir = mkdtempSync(join(tmpdir(), "tedix-lane-agent-"));
	dirs.push(dir);
	return dir;
}

describe("Devin lane credential handoff", () => {
	test("auth and lane handoff select the admitted principal from two bindings", async () => {
		const host = temp();
		const lane = join(temp(), "tedix-agent");
		process.env.TEDIX_CONFIG_DIR = host;
		writeExternalAgentProfile("connect", profile);
		writeExternalAgentProfile("connect", {
			...profile,
			sessions: {
				"devin:other-session": {
					...profile.sessions[sessionKey]!,
					id: "other",
					externalSessionKey: "devin:other-session",
				},
			},
		});
		const stored = readExternalAgentProfile("connect")!;
		writeExternalAgentProfile("connect@principal-other", {
			...profile,
			principalId: "other-principal",
			key: "local-other",
			sessions: {
				[sessionKey]: { ...profile.sessions[sessionKey]!, id: "other-binding" },
			},
		});
		writeExternalAgentCredential(
			"connect",
			stored,
			stored.sessions[sessionKey]!,
			"lane-session-token",
			Date.now() + 200_000,
		);
		const authOptions = {
			workspace: "connect",
			organization: profile.organizationId,
			sessionKey,
			fetch: () => {
				throw new Error("a fresh cache needs no exchange");
			},
		};
		const hostAuth = await resolveExternalAgentAuth({
			...authOptions,
			selector: profile.key,
		});
		expect(hostAuth.source).toBe("external-agent:devin-local-ada:session-id");
		expect(hostAuth.headers).toEqual({
			Authorization: "Bearer lane-session-token",
		});
		for (const selector of ["1", "unknown-principal"]) {
			await expect(
				resolveExternalAgentAuth({ ...authOptions, selector }),
			).rejects.toThrow("ambiguous principal bindings");
		}

		const result = await writeLaneExternalAgentCredential({
			...authOptions,
			principalKey: profile.key,
			storeDir: lane,
		});
		expect(result.principalKey).toBe("devin-local-ada");
		expect(existsSync(join(host, "external-agent-credentials.json"))).toBe(
			false,
		);
		expect(existsSync(join(lane, "external-agent-credentials.json"))).toBe(
			false,
		);
		const written = readFileSync(join(lane, "external-agents.json"), "utf8");
		expect(written).not.toContain("sk_host_secret_never_in_lane");
		expect(written).not.toContain("devin:other-session");

		// Inside the lane the host store is unreachable; only the lane store is read.
		chmodSync(join(host, "external-agents.json"), 0o000);
		process.env.TEDIX_LANE_AGENT_STORE = lane;
		process.env.TEDIX_AGENT_SESSION = sessionKey;
		const auth = await resolveExternalAgentAuth({
			workspace: "connect",
			selector: "devin-local-ada",
			fetch: () => {
				throw new Error("the lane never exchanges");
			},
		});
		expect(auth.headers).toEqual({
			Authorization: "Bearer lane-session-token",
		});
		chmodSync(join(host, "external-agents.json"), 0o600);
	});

	test("a heartbeat reuses a credential past renewal while the gateway still honors it", async () => {
		process.env.TEDIX_CONFIG_DIR = temp();
		writeExternalAgentProfile("connect", profile);
		const stored = readExternalAgentProfile("connect")!;
		writeExternalAgentCredential(
			"connect",
			stored,
			stored.sessions[sessionKey]!,
			"still-valid-token",
			Date.now() - 1,
			{ validUntil: Date.now() + 200_000 },
		);
		const exchanged: string[] = [];
		const options = {
			workspace: "connect",
			sessionKey,
			selector: "devin-local-ada",
			fetch: (input: string | URL | Request) => {
				exchanged.push(String(input));
				throw new Error("exchange attempted");
			},
		};

		const auth = await resolveExternalAgentAuth({
			...options,
			reuseValidCredentialForMs: 45_000,
		});
		expect(auth.headers).toEqual({ Authorization: "Bearer still-valid-token" });
		expect(exchanged).toEqual([]);
		// Other callers still renew at the renewal point.
		await expect(resolveExternalAgentAuth(options)).rejects.toThrow(
			"exchange attempted",
		);
		await expect(
			resolveExternalAgentAuth({
				...options,
				reuseValidCredentialForMs: 300_000,
			}),
		).rejects.toThrow("exchange attempted");
	});
});
