import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportPortableTedi, importPortableTedi } from "./portable-tedi";
import {
	gatewayPortableTediDestination,
	gatewayPortableTediSource,
	type PortableTediSource,
} from "./portable-tedi-gateway";
import { runGit } from "./portable-tedi-git";

const tediId = "a4d6765f-786b-446b-b9d1-3573b4330b9a";
const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
const importAccess = {
	tediId,
	manifestSha256: "0".repeat(64),
	snapshot: {
		url: `https://api.tedix.dev/portable/tedis/${tediId}/import`,
		token: "test-import-token",
		expiresAt,
	},
	git: {
		remote: "https://git.tedix.dev/tedi.git",
		token: "test-git-token",
		expiresAt,
	},
};

function git(...args: string[]): string {
	const result = Bun.spawnSync(["git", ...args]);
	if (result.exitCode !== 0) {
		throw new Error(new TextDecoder().decode(result.stderr));
	}
	return new TextDecoder().decode(result.stdout).trim();
}

async function sourceRepo(base: string, secretInHistory = false) {
	const repo = join(base, "source");
	git("init", "-b", "main", repo);
	await writeFile(
		join(repo, "SOUL.md"),
		secretInHistory ? `sk_${"a".repeat(32)}\n` : "Original identity\n",
	);
	git("-C", repo, "add", "SOUL.md");
	git(
		"-C",
		repo,
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.com",
		"commit",
		"-m",
		"first operating file",
	);
	await writeFile(join(repo, "SOUL.md"), "Current identity\n");
	git("-C", repo, "add", "SOUL.md");
	git(
		"-C",
		repo,
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.com",
		"commit",
		"-m",
		"second operating file",
	);
	return repo;
}

function mockSource(remote: string | null): PortableTediSource {
	const row = JSON.stringify({
		id: "fact-one",
		content: "A remembered fact",
		factType: "fact",
		confidence: 1,
		accessCount: 0,
		usageCount: 0,
	});
	return {
		gitAccess: async () => ({
			...(remote
				? {
						repoFound: true as const,
						remote,
						token: "test-token",
						expiresAt,
					}
				: { repoFound: false as const }),
			snapshot: {
				url: `https://api.tedix.dev/portable/tedis/${tediId}/snapshot`,
				token: "test-snapshot-token",
				expiresAt,
			},
			identity: {
				name: "Tedi A",
				slug: "tedi-a",
				displayName: null,
				personality: null,
				avatar: null,
				timezone: null,
				language: null,
				tags: [],
				installedSkills: [],
				installedPlugins: [],
			},
			bindings: {
				runtimeProfile: null,
				policyPack: null,
				workspaceTemplateSet: null,
				apps: [],
			},
		}),
		readPage: async (input: { section: string; afterId?: string }) => {
			if (input.section !== "memoryFacts" || input.afterId) {
				return { text: "", nextAfterId: null, rowCount: 0 };
			}
			return {
				text: row,
				nextAfterId: null,
				rowCount: 1,
			};
		},
	};
}

describe("portable tedi Git bundle", () => {
	test("round-trips snapshot rows and restores the original artifacts head", async () => {
		const base = await mkdtemp(join(tmpdir(), "tedix-portable-test-"));
		try {
			const source = await sourceRepo(base);
			const sourceHead = git("-C", source, "rev-parse", "HEAD");
			const remote = join(base, "destination.git");
			git("init", "--bare", "-b", "main", remote);
			const { bundlePath } = await exportPortableTedi({
				tediId,
				outputPath: join(base, "export", "tedi.bundle"),
				source: mockSource(source),
			});
			const received: unknown[] = [];
			let verifiedHead: string | undefined;
			await importPortableTedi({
				bundlePath,
				destinationSlug: "restored-tedi",
				destination: {
					async begin(manifest) {
						return {
							...importAccess,
							manifestSha256: createHash("sha256")
								.update(JSON.stringify(manifest))
								.digest("hex"),
							git: { ...importAccess.git, remote },
						};
					},
					async upload({ section, rows }) {
						received.push({ section, rows });
					},
					async verify() {
						verifiedHead = git("-C", remote, "rev-parse", "refs/heads/main");
					},
				},
			});
			expect(received).toEqual([
				{
					section: "memoryFacts",
					rows: [expect.objectContaining({ content: "A remembered fact" })],
				},
			]);
			expect(verifiedHead).toBe(sourceHead);
		} finally {
			await rm(base, { recursive: true, force: true });
		}
	});

	test("runGit kills a stalled Git command and reports its deadline without the token", async () => {
		const base = await mkdtemp(join(tmpdir(), "tedix-portable-test-"));
		try {
			const token = "test-git-token";
			await writeFile(
				join(base, "git"),
				'#!/bin/sh\nprintf "%s\\n" "$TEST_GIT_TOKEN" >&2\nexec /bin/sleep 30\n',
				{ mode: 0o700 },
			);
			await expect(
				runGit(["-C", base, "push", "destination"], {
					env: { ...process.env, PATH: base, TEST_GIT_TOKEN: token },
					token,
					timeoutMs: 100,
				}),
			).rejects.toThrow(/^Git push timed out after 100ms$/);
		} finally {
			await rm(base, { recursive: true, force: true });
		}
	}, 2_000);

	test("rejects a credential removed from the current tree but retained in history", async () => {
		const base = await mkdtemp(join(tmpdir(), "tedix-portable-test-"));
		try {
			const source = await sourceRepo(base, true);
			await expect(
				exportPortableTedi({
					tediId,
					outputPath: join(base, "tedi.bundle"),
					source: mockSource(source),
				}),
			).rejects.toThrow(/credential-shaped content/);
		} finally {
			await rm(base, { recursive: true, force: true });
		}
	});
});

describe("portable tedi signed requests", () => {
	test("snapshot reads and import uploads time out when the server never answers", async () => {
		const realFetch = globalThis.fetch;
		globalThis.fetch = ((_url: unknown, init?: RequestInit) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () =>
					reject(init.signal?.reason),
				);
			})) as typeof fetch;
		try {
			const client = {} as never;
			const source = gatewayPortableTediSource(client, {
				requestTimeoutMs: 20,
			});
			await expect(
				source.readPage({
					tediId,
					section: "memoryFacts",
					access: await mockSource(null).gitAccess(tediId),
				}),
			).rejects.toThrow(/memoryFacts.*timed out/i);
			await expect(
				gatewayPortableTediDestination(client, {
					requestTimeoutMs: 20,
				}).upload({
					access: importAccess,
					section: "memoryFacts",
					rows: [],
				}),
			).rejects.toThrow(/memoryFacts.*timed out/i);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("names the section when an import upload returns an HTML success page", async () => {
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response("<html>sign in</html>", {
				status: 200,
				headers: { "Content-Type": "text/html" },
			})) as unknown as typeof fetch;
		try {
			await expect(
				gatewayPortableTediDestination({} as never).upload({
					access: importAccess,
					section: "memoryFacts",
					rows: [],
				}),
			).rejects.toThrow(/memoryFacts.*JSON.*200.*text\/html/i);
		} finally {
			globalThis.fetch = realFetch;
		}
	});
});

describe("portable tedi import begin", () => {
	test("recovers from a rate limit when starting an import", async () => {
		let calls = 0;
		const client = {
			runCode: async () => {
				calls++;
				if (calls === 1) {
					throw new Error('Rate limit exceeded {"retryAfter":1}');
				}
				return { ...importAccess, completionEvidence: { receipt: "r" } };
			},
		} as never;
		await expect(
			gatewayPortableTediDestination(client).begin({} as never, "tedi-a"),
		).resolves.toHaveProperty("tediId", tediId);
		expect(calls).toBe(2);
	});
});
