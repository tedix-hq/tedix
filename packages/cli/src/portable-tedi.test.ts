import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportPortableTedi } from "./portable-tedi";

const tediId = "a4d6765f-786b-446b-b9d1-3573b4330b9a";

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

function mockSource(remote: string | null, factContent = "A remembered fact") {
	const row = JSON.stringify({
		id: "fact-one",
		content: factContent,
		factType: "fact",
		confidence: 1,
		accessCount: 0,
		usageCount: 0,
	});
	return {
		gitAccess: async () => ({
			...(remote
				? {
						repoFound: true,
						remote,
						token: "test-token",
						expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
					}
				: { repoFound: false }),
			snapshot: {
				url: "https://api.tedix.dev/portable/tedis/a4d6765f-786b-446b-b9d1-3573b4330b9a/snapshot",
				token: "test-snapshot-token",
				expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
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
	} as never;
}

describe("portable tedi Git bundle", () => {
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
