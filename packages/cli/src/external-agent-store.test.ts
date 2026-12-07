import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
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
	migrateExternalAgentStore,
	clearBootstrapApproval,
	discardExternalAgentCredential,
	externalAgentProfileSlot,
	externalAgentSessionWorkspaces,
	readBootstrapApproval,
	readExternalAgentProfile,
	writeBootstrapApproval,
	readExternalAgentCredential,
	writeExternalAgentCredential,
	removeExternalAgentSession,
	SESSION_IDLE_RETENTION_MS,
	writeExternalAgentProfile,
	writeExternalAgentSession,
} from "./external-agent-store";
import { beginFileLock } from "./local-file-lock";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

describe("external-agent credential store", () => {
	test("keeps another organization's principal beside the workspace's own", () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		writeExternalAgentProfile(
			"connect",
			{
				organizationId: "tedix-id",
				organizationAliases: ["tedix", "org_tedix"],
				principalId: "principal-id",
				key: "local-ada-mac",
				displayName: "Ada's Mac",
				aihClient: {
					clientId: "fixture-client",
					clientSecret: "fixture-secret",
					tokenUrl: "https://auth.example.test/token",
					resource: "https://example.test/mcp",
				},
				scopes: ["mcp:work.read"],
				mcpUrl: "https://connect.mcp.tedix.dev/mcp",
				createdAt: "2026-11-26T00:00:00.000Z",
				sessions: {},
			},
			{ configDir },
		);
		const slot = (organization?: string) =>
			externalAgentProfileSlot("connect", "codex:session-1", {
				configDir,
				organization,
			});
		expect(slot("org_tedix")).toBe("connect");
		// A Tedix principal must never act for Acme Work.
		expect(slot("org_acme")).toBe("connect@org_acme");
	});

	test("uses another organization's machine principal from any harness", () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		const profile = {
			organizationId: "tedix-id",
			organizationAliases: ["org_tedix"],
			principalId: "codex-principal",
			key: "codex-ada",
			displayName: "Ada Codex",
			aihClient: {
				clientId: "fixture-client",
				clientSecret: "fixture-secret",
				tokenUrl: "https://auth.example.test/token",
				resource: "https://example.test/mcp",
			},
			scopes: ["mcp:work.read"],
			mcpUrl: "https://connect.mcp.tedix.dev/mcp",
			createdAt: "2026-11-26T00:00:00.000Z",
			sessions: {},
		};
		writeExternalAgentProfile("connect", profile, { configDir });
		const acme = {
			...profile,
			organizationId: "acme-id",
			organizationAliases: ["org_acme"],
		};
		writeExternalAgentProfile(
			"connect@org_acme",
			{ ...acme, principalId: "machine-principal", key: "local-ada-mac" },
			{ configDir },
		);
		const slot = (organization: string) =>
			externalAgentProfileSlot("connect", "claude-code:session-1", {
				configDir,
				organization,
			});
		expect(slot("org_acme")).toBe("connect@org_acme");
		// No principal for this organization: Claude enrolls its own.
		expect(slot("org_other")).toBe("connect#claude");
		writeExternalAgentProfile(
			"connect#claude@org_acme",
			{ ...acme, principalId: "claude-principal", key: "claude-code-ada" },
			{ configDir },
		);
		expect(slot("org_acme")).toBe("connect#claude@org_acme");
	});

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

describe("externalAgentSessionWorkspaces", () => {
	/**
	 * The lookup behind `sessionWorkspaceDrift`. A session recorded under one
	 * workspace must not appear bound to another, or the guard that refuses a
	 * drifted cross-organization write would pass it through.
	 */
	function seed() {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-session-binding-"));
		dirs.push(configDir);
		const base = {
			organizationId: "org-id",
			principalId: "principal-id",
			displayName: "Agent",
			aihClient: {
				clientId: "fixture-client",
				clientSecret: "fixture-secret",
				tokenUrl: "https://auth.example.test/token",
				resource: "https://example.test/mcp",
			},
			scopes: ["platform:admin"],
			mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
			createdAt: "2026-07-22T00:00:00.000Z",
		};
		const session = (key: string) => ({
			id: `id-${key}`,
			externalSessionKey: key,
			harness: "codex",
			harnessVersion: "1.2.3",
			modelProvider: "openai",
			modelId: "gpt-5.6",
			modelVersion: "2026-07-22",
			startedAt: new Date().toISOString(),
		});
		writeExternalAgentProfile(
			"tedix",
			{
				...base,
				key: "agent-a",
				sessions: { "codex:one": session("codex:one") },
			},
			{ configDir },
		);
		writeExternalAgentProfile(
			"acme-chat-recovery",
			{
				...base,
				key: "agent-b",
				sessions: { "codex:two": session("codex:two") },
			},
			{ configDir },
		);
		return configDir;
	}

	test("keeps a parked bootstrap approval until its slot has a profile", () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		const options = { configDir };
		const approval = {
			approvalRequestId: "33333333-3333-4333-8333-333333333333",
			input: { organizationId: "org-id", name: "External agent claude-code-x" },
			requestedAt: "2026-10-25T22:00:00.000Z",
		};
		writeBootstrapApproval("tedix#claude-code", approval, options);
		expect(readBootstrapApproval("tedix#claude-code", options)).toEqual(
			approval,
		);
		expect(readBootstrapApproval("tedix", options)).toBeNull();
		clearBootstrapApproval("tedix#claude-code", options);
		expect(readBootstrapApproval("tedix#claude-code", options)).toBeNull();

		writeBootstrapApproval("tedix#claude-code", approval, options);
		writeExternalAgentProfile(
			"tedix#claude-code",
			{
				organizationId: "org-id",
				principalId: "principal-id",
				key: "claude-code-x",
				displayName: "Claude",
				aihClient: {
					clientId: "fixture-client",
					clientSecret: "fixture-secret",
					tokenUrl: "https://auth.example.test/token",
					resource: "https://example.test/mcp",
				},
				scopes: ["platform:admin"],
				mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
				createdAt: "2026-10-25T22:01:00.000Z",
				sessions: {},
			},
			options,
		);
		// A bootstrapped slot never resumes a stale request.
		expect(readBootstrapApproval("tedix#claude-code", options)).toBeNull();
	});
	test("reports only the workspace that records the session", () => {
		const configDir = seed();
		expect(externalAgentSessionWorkspaces("codex:one", { configDir })).toEqual([
			"tedix",
		]);
		expect(externalAgentSessionWorkspaces("codex:two", { configDir })).toEqual([
			"acme-chat-recovery",
		]);
	});

	test("reports every workspace when one session spans two", () => {
		const configDir = seed();
		const shared = {
			id: "id-shared",
			externalSessionKey: "codex:one",
			harness: "codex",
			harnessVersion: "1.2.3",
			modelProvider: "openai",
			modelId: "gpt-5.6",
			modelVersion: "2026-07-22",
			startedAt: new Date().toISOString(),
		};
		writeExternalAgentProfile(
			"acme-chat-recovery",
			{
				organizationId: "org-id",
				principalId: "principal-id",
				key: "agent-b",
				displayName: "Agent",
				aihClient: {
					clientId: "fixture-client",
					clientSecret: "fixture-secret",
					tokenUrl: "https://auth.example.test/token",
					resource: "https://example.test/mcp",
				},
				scopes: ["platform:admin"],
				mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
				createdAt: "2026-07-22T00:00:00.000Z",
				sessions: { "codex:one": shared },
			},
			{ configDir },
		);
		expect(
			externalAgentSessionWorkspaces("codex:one", { configDir }).sort(),
		).toEqual(["acme-chat-recovery", "tedix"]);
	});

	test("returns nothing for an unrecorded or blank session", () => {
		const configDir = seed();
		expect(
			externalAgentSessionWorkspaces("codex:absent", { configDir }),
		).toEqual([]);
		expect(externalAgentSessionWorkspaces("   ", { configDir })).toEqual([]);
	});

	/** Mirrors `findStoredSession`: a bare id matches by harness-stripped suffix. */
	test("matches a bare session id by suffix", () => {
		const configDir = seed();
		expect(externalAgentSessionWorkspaces("one", { configDir })).toEqual([
			"tedix",
		]);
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

describe("retired stored API keys", () => {
	test("profiles holding only a key are dropped and the key leaves the store on the next write", () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		const legacy = {
			organizationId: "org",
			principalId: "principal",
			key: "agent",
			displayName: "Agent",
			apiKeyId: "key-id",
			rawApiKey: "sk_legacy_secret",
			scopes: ["mcp:work.read"],
			mcpUrl: "https://example.invalid/mcp",
			createdAt: "2026-10-04",
			sessions: {},
		};
		writeFileSync(
			join(configDir, "external-agents.json"),
			JSON.stringify({
				version: 1,
				workspaces: {
					keyOnly: legacy,
					both: { ...legacy, aihClient: concurrentProfile().aihClient },
				},
			}),
		);
		const options = { configDir };
		expect(readExternalAgentProfile("keyOnly", options)).toBeNull();
		expect(readExternalAgentProfile("both", options)).not.toHaveProperty(
			"rawApiKey",
		);
		writeExternalAgentProfile("connect", concurrentProfile(), options);
		const stored = readFileSync(
			join(configDir, "external-agents.json"),
			"utf8",
		);
		expect(stored).not.toContain("sk_legacy_secret");
		expect(stored).not.toContain("keyOnly");
	});
});

describe("external-agent concurrent storage", () => {
	test("parallel sessions retain their own credentials after a peer writes or ends", () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		const options = { configDir };
		const profile = concurrentProfile();
		writeExternalAgentProfile("connect", profile, options);
		const one = concurrentSession("one"),
			two = concurrentSession("two");
		writeExternalAgentSession("connect", profile, one, options);
		writeExternalAgentSession("connect", profile, two, options);
		writeExternalAgentCredential(
			"connect",
			profile,
			one,
			"one-token",
			Date.now() + 60_000,
			options,
		);
		writeExternalAgentCredential(
			"connect",
			profile,
			two,
			"two-token",
			Date.now() + 60_000,
			options,
		);
		// Older CLI processes rewrite only the canonical profile store.
		writeExternalAgentProfile("connect", profile, options);
		const tokens = join(configDir, "agent-session-tokens");
		const slot = readdirSync(tokens)[0]!;
		expect(
			statSync(join(tokens, slot, readdirSync(join(tokens, slot))[0]!)).mode &
				0o777,
		).toBe(0o600);
		expect(existsSync(join(configDir, "external-agent-credentials.json"))).toBe(
			false,
		);
		expect(readExternalAgentCredential("connect", profile, one, options)).toBe(
			"one-token",
		);
		expect(readExternalAgentCredential("connect", profile, two, options)).toBe(
			"two-token",
		);
		discardExternalAgentCredential("connect", options, "one");
		expect(
			readExternalAgentCredential("connect", profile, one, options),
		).toBeUndefined();
		expect(readExternalAgentCredential("connect", profile, two, options)).toBe(
			"two-token",
		);
		removeExternalAgentSession("connect", "one", options);
		expect(
			readExternalAgentCredential("connect", profile, one, options),
		).toBeUndefined();
		expect(readExternalAgentCredential("connect", profile, two, options)).toBe(
			"two-token",
		);
	});

	test("drops sessions idle past retention and renews without rewriting the store", () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		const options = { configDir };
		const old = new Date(
			Date.now() - SESSION_IDLE_RETENTION_MS - 60_000,
		).toISOString();
		const idle = { ...concurrentSession("idle"), startedAt: old };
		const renewed = { ...concurrentSession("renewed"), startedAt: old };
		const reopened = { ...concurrentSession("reopened"), startedAt: old };
		const profile = {
			...concurrentProfile(),
			sessions: { idle, renewed },
		};
		writeExternalAgentProfile("connect", profile, options);
		const path = join(configDir, "external-agents.json");
		const before = readFileSync(path, "utf8");
		const companion = join(configDir, "external-agent-credentials.json");
		writeFileSync(
			companion,
			JSON.stringify({ connect: { old: { binding: "old", expiresAt: 1 } } }),
		);
		// Renewal takes no lock, even with a writer holding the store lock and
		// a legacy companion file left to clean up.
		const locks = join(configDir, "locks");
		const writer = beginFileLock(join(locks, "external-agent-store"));
		const lockNames = readdirSync(locks);
		try {
			writeExternalAgentCredential(
				"connect",
				profile,
				renewed,
				"renewed-token",
				Date.now() + 60_000,
				options,
			);
		} finally {
			writer.release();
		}
		expect(readdirSync(locks)).toEqual(lockNames);
		expect(readFileSync(path, "utf8")).toBe(before);
		// A session reopened with its original server start time stays.
		writeExternalAgentSession("connect", profile, reopened, options);
		expect(existsSync(companion)).toBe(false);
		writeExternalAgentProfile("connect", concurrentProfile(), options);
		expect(
			Object.keys(
				readExternalAgentProfile("connect", options)!.sessions,
			).sort(),
		).toEqual(["renewed", "reopened"]);
		expect(
			readExternalAgentCredential("connect", profile, renewed, options),
		).toBe("renewed-token");
	});

	test("rejects principal replacement and preserves peer sessions without resurrecting removals", () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		const profile = concurrentProfile();
		writeExternalAgentProfile("connect", profile, { configDir });
		writeExternalAgentSession("connect", profile, concurrentSession("one"), {
			configDir,
		});
		const stale = readExternalAgentProfile("connect", { configDir })!;
		writeExternalAgentSession("connect", stale, concurrentSession("two"), {
			configDir,
		});
		expect(() =>
			writeExternalAgentProfile(
				"connect",
				{ ...profile, principalId: "intruder" },
				{ configDir },
			),
		).toThrow("changed concurrently");
		removeExternalAgentSession("connect", "one", { configDir });
		writeExternalAgentSession("connect", stale, concurrentSession("three"), {
			configDir,
		});
		expect(
			Object.keys(
				readExternalAgentProfile("connect", { configDir })!.sessions,
			).sort(),
		).toEqual(["three", "two"]);
		writeExternalAgentCredential(
			"connect",
			stale,
			stale.sessions.one!,
			"stale-token",
			Date.now() + 60_000,
			{ configDir },
		);
		expect(
			readExternalAgentCredential("connect", stale, stale.sessions.one!, {
				configDir,
			}),
		).toBeUndefined();
	});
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

test("migration preserves principal and session bindings, expires legacy tokens, and enforces the reader floor", () => {
	const configDir = mkdtempSync(join(tmpdir(), "tedix-store-migration-"));
	dirs.push(configDir);
	const options = { configDir };
	expect(() => migrateExternalAgentStore()).toThrow(
		"source checkouts cannot migrate it",
	);
	const session = {
		...concurrentSession("claude:one"),
		harness: "claude-code",
	};
	const profile = {
		...concurrentProfile(),
		key: "claude-local-ada",
		sessions: { [session.externalSessionKey]: session },
	};
	writeExternalAgentProfile("connect#claude", profile, options);
	expect(
		JSON.parse(readFileSync(join(configDir, "external-agents.json"), "utf8"))
			.version,
	).toBe(1);
	const companion = join(configDir, "external-agent-credentials.json");
	writeFileSync(
		companion,
		JSON.stringify({
			"connect#claude": {
				expired: {
					binding: "expired",
					accessToken: "expired-secret",
					expiresAt: 1,
				},
				live: {
					binding: "live",
					accessToken: "legacy-secret",
					expiresAt: Date.now() + 60_000,
				},
			},
		}),
	);
	expect(migrateExternalAgentStore(options)).toEqual({
		companionCredentials: 1,
		harnessFamilySlots: 0,
	});
	const canonical = externalAgentProfileSlot(
		"connect",
		session.externalSessionKey,
		options,
	);
	expect(canonical).toBe("connect@principal-principal");
	expect(readExternalAgentProfile(canonical, options)).toEqual(profile);
	expect(
		readExternalAgentCredential(canonical, profile, session, options),
	).toBeUndefined();
	writeExternalAgentCredential(
		canonical,
		profile,
		session,
		"fresh-token",
		Date.now() + 60_000,
		options,
	);
	expect(
		readExternalAgentCredential(canonical, profile, session, options),
	).toBe("fresh-token");
	// An older in-flight caller is redirected without recreating a family slot.
	writeExternalAgentSession(
		"connect#claude",
		profile,
		{ ...session, id: "same-principal-session" },
		options,
	);
	const path = join(configDir, "external-agents.json");
	let store = JSON.parse(readFileSync(path, "utf8"));
	expect(store.version).toBe(2);
	expect(Object.keys(store.workspaces)).toEqual([canonical]);
	expect(
		store.workspaces[canonical].sessions[session.externalSessionKey].id,
	).toBe("same-principal-session");
	expect(readFileSync(path, "utf8")).not.toContain("legacy-secret");
	expect(readFileSync(companion, "utf8")).not.toContain("expired-secret");
	writeFileSync(
		companion,
		JSON.stringify({ old: { expired: { expiresAt: 1 } } }),
	);
	expect(migrateExternalAgentStore(options)).toEqual({
		companionCredentials: 0,
		harnessFamilySlots: 0,
	});
	expect(existsSync(companion)).toBe(false);
	store = JSON.parse(readFileSync(path, "utf8"));
	store.minimumCliVersion = "999.0.0";
	writeFileSync(path, JSON.stringify(store));
	expect(() => readExternalAgentProfile(canonical, options)).toThrow(
		"requires Tedix CLI 999.0.0",
	);
});
