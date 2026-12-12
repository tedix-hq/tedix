import { afterEach, describe, expect, test } from "bun:test";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	externalAgentProfileSlot,
	readExternalAgentProfile,
	readExternalAgentCredential,
	writeExternalAgentCredential,
	removeExternalAgentSession,
	writeExternalAgentProfile,
	writeExternalAgentSession,
	storedSessionByKey,
} from "./external-agent-store";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

describe("external-agent credential store", () => {
	test("round-trips a profile and hardens the secret file to 0600", () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		writeExternalAgentProfile(
			"tedix",
			{
				organizationId: "org-id",
				principalId: "principal-id",
				key: "codex-ada",
				displayName: "Ada Codex",
				aihClient: {
					clientId: "fixture-client",
					clientSecret: "fixture-secret",
					tokenUrl: "https://auth.example.test/token",
					resource: "https://example.test/mcp",
				},
				scopes: ["platform:admin"],
				mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
				createdAt: "2026-07-22T00:00:00.000Z",
				sessions: {
					"codex:session-1": {
						id: "session-id",
						externalSessionKey: "codex:session-1",
						harness: "codex",
						harnessVersion: "1.2.3",
						modelProvider: "openai",
						modelId: "gpt-5.6",
						modelVersion: "2026-07-22",
						startedAt: new Date().toISOString(),
					},
				},
			},
			{ configDir },
		);

		expect(statSync(join(configDir, "external-agents.json")).mode & 0o777).toBe(
			0o600,
		);
		expect(
			readExternalAgentProfile("tedix", { configDir })?.aihClient?.clientSecret,
		).toBe("fixture-secret");

		const profile = readExternalAgentProfile("tedix", { configDir })!;
		const session = profile.sessions["codex:session-1"]!;
		writeExternalAgentCredential(
			"tedix",
			profile,
			session,
			"cached-token-secret",
			Date.now() + 60_000,
			{ configDir },
		);
		expect(
			readExternalAgentCredential("tedix", profile, session, { configDir }),
		).toBe("cached-token-secret");
		expect(
			JSON.stringify(readExternalAgentProfile("tedix", { configDir })),
		).not.toContain("cached-token-secret");
		for (const changed of [
			{ ...profile, organizationId: "other-org" },
			{ ...profile, principalId: "other-agent" },
			{
				...profile,
				aihClient: { ...profile.aihClient!, clientSecret: "rotated" },
			},
			{ ...profile, mcpUrl: "https://other.example/mcp" },
			{ ...profile, scopes: [] },
		])
			expect(
				readExternalAgentCredential("tedix", changed, session, { configDir }),
			).toBeUndefined();
		expect(
			readExternalAgentCredential(
				"tedix",
				profile,
				{ ...session, id: "other-session" },
				{ configDir },
			),
		).toBeUndefined();
		writeExternalAgentCredential(
			"tedix",
			profile,
			session,
			"expired",
			Date.now() - 1,
			{ configDir },
		);
		expect(
			readExternalAgentCredential("tedix", profile, session, { configDir }),
		).toBeUndefined();
		writeExternalAgentCredential(
			"tedix",
			profile,
			session,
			"cached-token-secret",
			Date.now() + 60_000,
			{ configDir },
		);

		removeExternalAgentSession("tedix", "codex:session-1", { configDir });
		expect(
			readExternalAgentCredential("tedix", profile, session, { configDir }),
		).toBeUndefined();
		expect(readExternalAgentProfile("tedix", { configDir })?.sessions).toEqual(
			{},
		);
	});
});

function concurrentProfile() {
	return {
		organizationId: "org",
		principalId: "principal",
		key: "agent",
		displayName: "Agent",
		aihClient: {
			clientId: "fixture-client",
			clientSecret: "fixture-secret",
			tokenUrl: "https://auth.example.test/token",
			resource: "https://example.test/mcp",
		},
		scopes: ["mcp:work.read"],
		mcpUrl: "https://example.invalid/mcp",
		createdAt: "2026-10-04",
		sessions: {},
	};
}
function concurrentSession(key: string) {
	return {
		id: key,
		externalSessionKey: key,
		harness: "codex",
		harnessVersion: "1",
		modelProvider: "openai",
		modelId: "gpt-6",
		modelVersion: "1",
		startedAt: new Date().toISOString(),
	};
}

test("migrates the session lookup on first read and preserves both server bindings", () => {
	const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
	dirs.push(configDir);
	const options = { configDir };
	const path = join(configDir, "external-agents.json");
	const slot = "connect@principal-principal";
	const oldKey = "thread-host:existing";
	const key = "t3:existing";
	const harness = "t3";
	const profileAlias = `connect#${harness}`;
	const legacy = { ...concurrentSession(oldKey), harness: "thread-host" };
	writeFileSync(
		path,
		JSON.stringify({
			version: 2,
			profileAliases: { "connect#thread-host": slot },
			workspaces: {
				[slot]: {
					...concurrentProfile(),
					key: "thread-host-machine",
					sessions: { [oldKey]: legacy },
				},
			},
		}),
	);
	expect(externalAgentProfileSlot("connect", key, options)).toBe(slot);
	const upgraded = JSON.parse(readFileSync(path, "utf8"));
	expect(upgraded.profileAliases).toEqual({ [profileAlias]: slot });
	expect(upgraded.workspaces[slot].sessions).toEqual({ [key]: legacy });
	const profile = readExternalAgentProfile(profileAlias, options)!;
	expect(storedSessionByKey(profile, oldKey)).toEqual(legacy);
	writeExternalAgentCredential(
		slot,
		profile,
		legacy,
		"legacy-token",
		Date.now() + 60_000,
		options,
	);
	const current = { ...concurrentSession(key), harness };
	writeExternalAgentSession(slot, profile, current, options);
	const both = readExternalAgentProfile(slot, options)!;
	expect(storedSessionByKey(both, key)?.id).toBe(current.id);
	expect(readExternalAgentCredential(slot, both, legacy, options)).toBe(
		"legacy-token",
	);
	removeExternalAgentSession(slot, oldKey, options);
	expect(
		storedSessionByKey(readExternalAgentProfile(slot, options)!, key)?.id,
	).toBe(current.id);
});

describe("external-agent concurrent storage", () => {
	test("independent processes preserve simultaneous workspace and session writes", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		const modulePath = new URL("./external-agent-store.ts", import.meta.url)
			.pathname;
		const profile = concurrentProfile();
		writeExternalAgentProfile("connect", profile, { configDir });
		const workers = Array.from({ length: 4 }, (_, n) => {
			const code = `import {writeExternalAgentProfile,writeExternalAgentSession,readExternalAgentProfile,writeExternalAgentCredential,removeExternalAgentSession} from ${JSON.stringify(modulePath)};
			const configDir=${JSON.stringify(configDir)}, profile=${JSON.stringify(profile)};
			writeExternalAgentProfile("peer-${n}",profile,{configDir});
			for(let i=0;i<8;i++){const key="session-${n}-"+i;const session={...${JSON.stringify(concurrentSession("fixture"))},id:key,externalSessionKey:key};writeExternalAgentSession("connect",profile,session,{configDir});writeExternalAgentCredential("connect",profile,session,"fixture-token",Date.now()+60000,{configDir});if(i===0) removeExternalAgentSession("connect",key,{configDir});}
			if(!readExternalAgentProfile("peer-${n}",{configDir})) throw new Error("lost workspace");`;
			return Bun.spawn([process.execPath, "-e", code], {
				stdout: "pipe",
				stderr: "pipe",
			});
		});
		for (const worker of workers) {
			const error = await new Response(worker.stderr).text();
			expect(await worker.exited, error).toBe(0);
		}
		expect(
			Object.keys(readExternalAgentProfile("connect", { configDir })!.sessions),
		).toHaveLength(28);
		const current = readExternalAgentProfile("connect", { configDir })!;
		for (const session of Object.values(current.sessions))
			expect(
				readExternalAgentCredential("connect", current, session, { configDir }),
			).toBe("fixture-token");
		for (let n = 0; n < 4; n++)
			expect(
				readExternalAgentProfile(`peer-${n}`, { configDir })?.principalId,
			).toBe("principal");
	});
});

test("never authenticates from either retired credential map", () => {
	const configDir = mkdtempSync(join(tmpdir(), "tedix-retired-cache-"));
	dirs.push(configDir);
	const options = { configDir };
	const profile = concurrentProfile();
	const session = concurrentSession("one");
	writeExternalAgentProfile("connect", profile, options);
	writeExternalAgentSession("connect", profile, session, options);
	writeExternalAgentCredential(
		"connect",
		profile,
		session,
		"cached-token",
		Date.now() + 60_000,
		options,
	);
	const cachePath = join(configDir, "external-agent-credentials.json");
	const tokens = join(configDir, "agent-session-tokens");
	const slot = readdirSync(tokens)[0]!;
	const entry = JSON.parse(
		readFileSync(
			join(tokens, slot, readdirSync(join(tokens, slot))[0]!),
			"utf8",
		),
	);
	writeFileSync(
		cachePath,
		JSON.stringify({ connect: { [entry.binding]: entry } }),
	);
	const storePath = join(configDir, "external-agents.json");
	const store = JSON.parse(readFileSync(storePath, "utf8"));
	store.credentials = { connect: entry };
	writeFileSync(storePath, JSON.stringify(store));
	rmSync(tokens, { recursive: true });
	expect(
		readExternalAgentCredential("connect", profile, session, options),
	).toBeUndefined();
	writeFileSync(cachePath, "invalid legacy cache");
	writeExternalAgentCredential(
		"connect",
		profile,
		session,
		"fresh-token",
		Date.now() + 60_000,
		options,
	);
	expect(
		readExternalAgentCredential("connect", profile, session, options),
	).toBe("fresh-token");
});
