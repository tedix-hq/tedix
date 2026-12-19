import { dirname } from "node:path/posix";
import git from "isomorphic-git";
import { describe, expect, it, vi } from "vite-plus/test";
import { deriveToolWriteCapability } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { toolClassDeclarationGap } from "@tedix/api-contract/utils/tool-declared-class";
import type { McpServer } from "@tedix/mcp-shared/server";
import { GitMemoryFs } from "@tedix/worker-kit/git-memory-fs";
import {
	listStarterChanges,
	listStarterCommits,
	readRepoText,
	resolveStarterBaseline,
	themeSourceWithStarterCommit,
} from "./starter-source";
import { registerStarterTools } from "./tools-starter";
import type { SiteBuilderToolContext } from "./tools-shared";

async function makeRepo(files: Record<string, string>) {
	const fs = new GitMemoryFs();
	const dir = "/repo";
	const options = { fs, dir };
	await git.init({ ...options, defaultBranch: "main" });

	const repo = {
		async readCommit(oid: string) {
			const { commit } = await git.readCommit({ ...options, oid });
			return { hash: oid, treeHash: commit.tree };
		},
		async readTree(oid: string) {
			const { tree } = await git.readTree({ ...options, oid });
			return tree.map(({ path, oid, mode, type }) => ({
				name: path,
				hash: oid,
				mode,
				type,
			}));
		},
		async readBlob(oid: string) {
			const { blob } = await git.readBlob({ ...options, oid });
			return new Blob([Uint8Array.from(blob)]);
		},
		async log({ ref, limit }: { ref?: string; limit?: number }) {
			const commits = await git.log({ ...options, ref, depth: limit });
			return commits.map(({ oid }) => ({ hash: oid }));
		},
	} as unknown as ArtifactsRepo;

	async function commitFiles(changes: Record<string, string | null>) {
		for (const [filepath, content] of Object.entries(changes)) {
			if (content === null) {
				await git.remove({ ...options, filepath });
			} else {
				const path = `${dir}/${filepath}`;
				await fs.promises.mkdir(dirname(path), { recursive: true });
				await fs.promises.writeFile(path, content);
				await git.add({ ...options, filepath });
			}
		}
		return git.commit({
			...options,
			message: "Fixture update",
			author: { name: "Test", email: "test@example.com", timestamp: 1 },
		});
	}

	return { repo, head: await commitFiles(files), commitFiles };
}

describe("starter source", () => {
	it("classifies starter updates and excludes the changed site manifest", async () => {
		const hero = "src/components/Hero.astro";
		const current = "src/components/nested/Current.astro";
		const about = "src/pages/about.astro";
		const added = "src/components/New.astro";
		const manifest = "src/theme-source.json";
		const starter = await makeRepo({
			[hero]: "v1",
			[current]: "v1",
			[about]: "starter page",
			[manifest]: '{"version":2}',
		});
		const toCommit = await starter.commitFiles({
			[hero]: "v2",
			[current]: "v2",
			[about]: null,
			[added]: "starter addition",
			[manifest]: '{"version":2,"custom":"starter"}',
		});
		const site = await makeRepo({
			[hero]: "v1",
			[current]: "v2",
			[about]: "site edit",
			[added]: "site addition",
		});

		const { changes, counts } = await listStarterChanges({
			siteRepo: site.repo,
			siteHead: site.head,
			starterRepo: starter.repo,
			fromCommit: starter.head,
			toCommit,
			templateSlug: "tedix",
		});

		expect(changes).toHaveLength(4);
		expect(changes).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					path: hero,
					kind: "modified",
					status: "clean",
				}),
				expect.objectContaining({
					path: current,
					kind: "modified",
					status: "current",
				}),
				expect.objectContaining({
					path: about,
					kind: "deleted",
					status: "conflict",
				}),
				expect.objectContaining({
					path: added,
					kind: "added",
					status: "conflict",
				}),
			]),
		);
		expect(counts).toEqual({ clean: 1, conflict: 2, current: 1 });
	});

	it("uses the oldest upstream match until the site records an applied starter commit", async () => {
		const marker = {
			templateSlug: "tedix",
			snapshotHash: "old-snapshot",
			upstreamStarterRevision: "abc123",
		};
		const starter = await makeRepo({
			".cms-starter.json": JSON.stringify(marker),
		});
		const applied = await starter.commitFiles({
			".cms-starter.json": JSON.stringify({
				...marker,
				snapshotHash: "new-snapshot",
			}),
		});
		const site = await makeRepo({
			"src/theme-source.json": '{"version":2,"custom":"keep-me"}',
			"src/theme-release.json": '{"upstreamStarterRevision":"abc123"}',
		});
		const baselineInput = {
			siteRepo: site.repo,
			siteHead: site.head,
			starterRepo: starter.repo,
			templateSlug: "tedix",
		};
		expect(await resolveStarterBaseline(baselineInput)).toEqual({
			commit: starter.head,
			via: "upstream_revision",
		});

		const change = await themeSourceWithStarterCommit(
			site.repo,
			site.head,
			applied,
		);
		if (!("content" in change)) throw new Error("Expected a manifest write");
		expect(JSON.parse(change.content)).toEqual({
			version: 2,
			custom: "keep-me",
			starterCommit: applied,
		});
		const siteHead = await site.commitFiles({ [change.path]: change.content });
		expect(
			await resolveStarterBaseline({ ...baselineInput, siteHead }),
		).toEqual({
			commit: applied,
			via: "theme_source",
		});
	});

	it("extracts valid starter metadata and ignores malformed markers in history", async () => {
		const marker = {
			templateSlug: "tedix",
			snapshotHash: "snapshot",
			upstreamStarterRevision: "abc123",
		};
		const starter = await makeRepo({ ".cms-starter.json": "{" });
		const latest = await starter.commitFiles({
			".cms-starter.json": JSON.stringify(marker),
		});

		expect(await listStarterCommits(starter.repo)).toMatchObject([
			{
				commit: latest,
				snapshotHash: "snapshot",
				upstreamStarterRevision: "abc123",
			},
			{
				commit: starter.head,
				snapshotHash: null,
				upstreamStarterRevision: null,
			},
		]);
		expect(
			await readRepoText(starter.repo, latest, "src/missing.astro"),
		).toBeNull();
	});

	it("declares starter apply as destructive and importable by the catalog", () => {
		const registerTool = vi.fn<McpServer["registerTool"]>();
		registerStarterTools(
			{ registerTool } as unknown as McpServer,
			{} as SiteBuilderToolContext,
		);
		const apply = registerTool.mock.calls.find(
			([name]) => name === "theme_starter_apply",
		);
		if (!apply) throw new Error("Starter apply was not registered");
		const [, definition] = apply;
		const writeCapability = deriveToolWriteCapability(definition.annotations);
		expect(writeCapability).toBe("destructive");
		expect(
			toolClassDeclarationGap({ writeCapability, meta: definition._meta }),
		).toBeNull();
	});
});
