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
	readExternalAgentProfile,
	removeExternalAgentSession,
	writeExternalAgentProfile,
	writeExternalAgentSession,
} from "./external-agent-profile-slots";
import {
	discardExternalAgentCredential,
	readExternalAgentCredential,
	writeExternalAgentCredential,
} from "./external-agent-credential-cache";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

describe("external-agent credential store", () => {
	test("refuses to overwrite an unmigrated host store", () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		const path = join(configDir, "external-agents.json");
		const original = JSON.stringify({
			version: 1,
			workspaces: { peer: concurrentProfile() },
		});
		writeFileSync(path, original);
		expect(() =>
			writeExternalAgentProfile("connect", concurrentProfile(), { configDir }),
		).toThrow();
		expect(readFileSync(path, "utf8")).toBe(original);
	});

	test("keeps the configured Lead session across an offline gap while pruning its idle peers", () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		const options = { configDir };
		const lead = {
			...concurrentSession("codex:lead"),
			startedAt: new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString(),
		};
		const peer = {
			...concurrentSession("codex:peer"),
			startedAt: lead.startedAt,
		};
		writeFileSync(
			join(configDir, "external-agents.json"),
			JSON.stringify({
				version: 2,
				workspaces: {
					connect: { ...concurrentProfile(), organizationAliases: ["team"] },
					"connect@org": {
						...concurrentProfile(),
						sessions: {
							[lead.externalSessionKey]: lead,
							[peer.externalSessionKey]: peer,
						},
					},
					"connect@other": {
						...concurrentProfile(),
						organizationId: "other",
						sessions: { [lead.externalSessionKey]: lead },
					},
				},
			}),
		);
		const configPath = join(configDir, "supervisor-lead.json");
		writeFileSync(
			configPath,
			JSON.stringify({
				enabled: true,
				workspace: "connect",
				organization: "team",
				cwd: configDir,
				playbook: "lead-playbook",
				status: "lead-status",
				executors: [{ executor: "codex", session: "lead" }],
			}),
		);

		const triggerPruning = () =>
			writeExternalAgentProfile("unrelated", concurrentProfile(), options);
		triggerPruning();
		expect(readExternalAgentProfile("connect@org", options)?.sessions).toEqual({
			[lead.externalSessionKey]: lead,
		});
		expect(
			readExternalAgentProfile("connect@other", options)?.sessions,
		).toEqual({});

		writeFileSync(configPath, JSON.stringify({ enabled: false }));
		triggerPruning();
		expect(readExternalAgentProfile("connect@org", options)?.sessions).toEqual(
			{},
		);
	});

	test("protects the profile secret and restricts cached credentials to their live session", () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		const session = concurrentSession("codex:session-1");
		writeExternalAgentProfile(
			"tedix",
			{
				...concurrentProfile(),
				sessions: { [session.externalSessionKey]: session },
			},
			{ configDir },
		);

		const profilePath = join(configDir, "external-agents.json");
		expect(statSync(profilePath).mode & 0o777).toBe(0o600);
		const profile = readExternalAgentProfile("tedix", { configDir })!;
		expect(profile.aihClient?.clientSecret).toBe("fixture-secret");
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
		expect(readFileSync(profilePath, "utf8")).not.toContain(
			"cached-token-secret",
		);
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

		discardExternalAgentCredential(
			"tedix",
			{ configDir },
			"codex:session-gone",
		);
		expect(
			readExternalAgentCredential("tedix", profile, session, { configDir }),
		).toBe("cached-token-secret");

		removeExternalAgentSession("tedix", session.externalSessionKey, {
			configDir,
		});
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

describe("external-agent concurrent storage", () => {
	test("independent processes preserve simultaneous workspace and session writes", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		const modulePath = new URL(
			"./external-agent-profile-slots.ts",
			import.meta.url,
		).pathname;
		const credentialModulePath = new URL(
			"./external-agent-credential-cache.ts",
			import.meta.url,
		).pathname;
		const profile = concurrentProfile();
		writeExternalAgentProfile("connect", profile, { configDir });
		const workers = Array.from({ length: 4 }, (_, n) => {
			const code = `import {writeExternalAgentProfile,writeExternalAgentSession,removeExternalAgentSession} from ${JSON.stringify(modulePath)};
			import {writeExternalAgentCredential} from ${JSON.stringify(credentialModulePath)};
			const configDir=${JSON.stringify(configDir)}, profile=${JSON.stringify(profile)};
			writeExternalAgentProfile("peer-${n}",profile,{configDir});
			for(let i=0;i<8;i++){const key="session-${n}-"+i;const session={...${JSON.stringify(concurrentSession("fixture"))},id:key,externalSessionKey:key};writeExternalAgentSession("connect",profile,session,{configDir});writeExternalAgentCredential("connect",profile,session,"fixture-token",Date.now()+60000,{configDir});if(i===0) removeExternalAgentSession("connect",key,{configDir});}`;
			return Bun.spawn([process.execPath, "-e", code], {
				stdout: "pipe",
				stderr: "pipe",
			});
		});
		for (const worker of workers) {
			const error = await new Response(worker.stderr).text();
			expect(await worker.exited, error).toBe(0);
		}
		const current = readExternalAgentProfile("connect", { configDir })!;
		expect(Object.keys(current.sessions)).toHaveLength(28);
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
