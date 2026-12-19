import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import git from "isomorphic-git";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	buildCandidateCommit,
	sendCandidateCommit,
	CANDIDATE_GIT_LIMITS,
	type CandidateCommitRecipe,
} from "./repository-candidate-git";
import { GitMemoryFs as CandidateGitMemoryFs } from "@tedix/worker-kit/git-memory-fs";

const remote = `https://${"a".repeat(32)}.artifacts.cloudflare.net/git/fixture/candidate.git`;
const person = {
	name: "Fixture executor",
	email: "executor@example.test",
	timestamp: 1760000000,
	timezoneOffset: 0,
};
const recipe: CandidateCommitRecipe = {
	message: "Apply fictional sealed candidate\n",
	author: person,
	committer: person,
};
const packet = (text: string) =>
	`${(Buffer.byteLength(text) + 4).toString(16).padStart(4, "0")}${text}`;
const advertisement = (base: string) =>
	new Response(
		packet("# service=git-receive-pack\n") +
			"0000" +
			packet(`${base} refs/heads/main\0report-status\n`) +
			"0000",
		{
			headers: {
				"Content-Type": "application/x-git-receive-pack-advertisement",
			},
		},
	);
const pack = new Uint8Array(32);
pack.set(new TextEncoder().encode("PACK"));
const sendInput = () => ({
	remote,
	targetRef: "refs/heads/main",
	expectedOldOid: "a".repeat(40),
	commitOid: "b".repeat(40),
	pack,
	authorization: "Bearer private-fixture-token",
	deadlineAt: Date.now() + 30_000,
	beforePost: vi.fn(async () => {}),
});

async function objectFixture() {
	const fs = new CandidateGitMemoryFs(),
		dir = "/fixture";
	await git.init({ fs, dir, defaultBranch: "main" });
	const blob = await git.writeBlob({
		fs,
		dir,
		blob: new TextEncoder().encode("before\n"),
	});
	const sibling = await git.writeBlob({
		fs,
		dir,
		blob: new TextEncoder().encode("unchanged"),
	});
	const subtree = await git.writeTree({
		fs,
		dir,
		tree: [
			{ mode: "100755", path: "file.ts", oid: blob, type: "blob" },
			{ mode: "120000", path: "link", oid: sibling, type: "blob" },
		],
	});
	const root = await git.writeTree({
		fs,
		dir,
		tree: [
			{ mode: "40000", path: "src", oid: subtree, type: "tree" },
			{ mode: "100644", path: "other", oid: sibling, type: "blob" },
			{ mode: "160000", path: "module", oid: "d".repeat(40), type: "commit" },
		],
	});
	const entries: Record<string, ArtifactsTreeEntry[]> = {
		[root]: [
			{ name: "src", mode: "40000", hash: subtree, type: "tree" },
			{ name: "other", mode: "100644", hash: sibling, type: "blob" },
			{ name: "module", mode: "160000", hash: "d".repeat(40), type: "gitlink" },
		],
		[subtree]: [
			{ name: "file.ts", mode: "100755", hash: blob, type: "exec" },
			{ name: "link", mode: "120000", hash: sibling, type: "symlink" },
		],
	};
	const input = {
		baseCommitOid: "c".repeat(40),
		baseTreeOid: root,
		frozenFiles: { "src/file.ts": "after\n" },
		selectedEntries: [{ path: "src/file.ts", blobRevision: blob, bytes: 7 }],
		commitRecipe: recipe,
		readTree: async (oid: string) => entries[oid] ?? null,
		deadlineAt: Date.now() + 30_000,
	};
	return { input, entries, root, sibling };
}

describe("explicit candidate object builder", () => {
	it("is deterministic and packs only changed objects, preserving sibling modes and OIDs", async () => {
		const f = await objectFixture(),
			first = await buildCandidateCommit(f.input),
			second = await buildCandidateCommit(f.input);
		expect(first.objectManifestDigest).toBe(second.objectManifestDigest);
		expect(first.pack).toEqual(second.pack);
		const fs = new CandidateGitMemoryFs(),
			dir = "/verify";
		await git.init({ fs, dir });
		await fs.promises.mkdir(`${dir}/.git/objects/pack`, { recursive: true });
		await fs.promises.writeFile(
			`${dir}/.git/objects/pack/pack-candidate.pack`,
			first.pack,
		);
		await git.indexPack({
			fs,
			dir,
			filepath: ".git/objects/pack/pack-candidate.pack",
		});
		const commit = (await git.readCommit({ fs, dir, oid: first.commitOid }))
			.commit;
		expect(commit.parent).toEqual([f.input.baseCommitOid]);
		const root = (await git.readTree({ fs, dir, oid: commit.tree })).tree;
		expect(root.find((entry) => entry.path === "other")).toMatchObject({
			mode: "100644",
			oid: f.sibling,
		});
		expect(root.find((entry) => entry.path === "module")).toMatchObject({
			mode: "160000",
			oid: "d".repeat(40),
		});
		const src = (
			await git.readTree({
				fs,
				dir,
				oid: root.find((entry) => entry.path === "src")!.oid,
			})
		).tree;
		expect(src.find((entry) => entry.path === "file.ts")).toMatchObject({
			mode: "100755",
		});
		expect(src.find((entry) => entry.path === "link")).toMatchObject({
			mode: "120000",
			oid: f.sibling,
		});
		await expect(git.readBlob({ fs, dir, oid: f.sibling })).rejects.toThrow();
		await expect(git.readTree({ fs, dir, oid: f.root })).rejects.toThrow();
	});
	it("refuses mismatched base blobs, changed provider trees and nonregular selected paths", async () => {
		const f = await objectFixture();
		await expect(
			buildCandidateCommit({
				...f.input,
				selectedEntries: [
					{ ...f.input.selectedEntries[0]!, blobRevision: "f".repeat(40) },
				],
			}),
		).rejects.toThrow("file_base");
		await expect(
			buildCandidateCommit({
				...f.input,
				frozenFiles: { "src/link": "change" },
				selectedEntries: [
					{ path: "src/link", blobRevision: f.sibling, bytes: 6 },
				],
			}),
		).rejects.toThrow("file_base");
		f.entries[f.root]![1]!.hash = "e".repeat(40);
		await expect(buildCandidateCommit(f.input)).rejects.toThrow(
			"tree_roundtrip",
		);
	});
});

describe("bounded receive-pack transport", () => {
	it("does not POST when the advertised base changed or authority denies", async () => {
		const input = sendInput();
		const fetcher = vi.fn(async () => advertisement("d".repeat(40)));
		expect(await sendCandidateCommit({ ...input, fetcher })).toEqual({
			kind: "rejected",
			reason: "candidate_git_base_changed",
		});
		expect(input.beforePost).not.toHaveBeenCalled();
		expect(fetcher).toHaveBeenCalledOnce();

		fetcher
			.mockClear()
			.mockImplementation(async () => advertisement(input.expectedOldOid));
		input.beforePost.mockRejectedValue(new Error("authority denied"));
		await expect(sendCandidateCommit({ ...input, fetcher })).rejects.toThrow(
			"authority denied",
		);
		expect(fetcher).toHaveBeenCalledOnce();
	});
	it("denies redirects, foreign endpoints, and oversized packs or advertisements", async () => {
		const input = sendInput();
		for (const remote of [
			"https://example.com/repo.git",
			input.remote + "?token=x",
			input.remote.replace("https://", "https://user:pass@"),
		])
			await expect(sendCandidateCommit({ ...input, remote })).rejects.toThrow(
				"remote",
			);
		await expect(
			sendCandidateCommit({
				...input,
				pack: new Uint8Array(CANDIDATE_GIT_LIMITS.packBytes + 1),
			}),
		).rejects.toThrow("pack");
		const redirect = vi.fn<typeof fetch>(
			async () =>
				new Response(null, {
					status: 307,
					headers: { Location: "https://example.com/repo.git" },
				}),
		);
		await expect(
			sendCandidateCommit({ ...input, fetcher: redirect }),
		).rejects.toThrow("http");
		expect(redirect).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({ redirect: "manual" }),
		);
		await expect(
			sendCandidateCommit({
				...input,
				fetcher: async () =>
					new Response("x".repeat(65537), {
						headers: {
							"Content-Type": "application/x-git-receive-pack-advertisement",
						},
					}),
			}),
		).rejects.toThrow("response_budget");
	});
	it.each([
		[
			"unpack rejected",
			packet("unpack bad pack\n") + packet("ng refs/heads/main failed\n"),
			{ kind: "rejected", reason: "candidate_git_unpack_rejected" },
		],
		[
			"wrong ref",
			packet("unpack ok\n") + packet("ok refs/heads/other\n"),
			{ kind: "unknown", reason: "candidate_git_publication_unknown" },
		],
		[
			"connection lost",
			null,
			{ kind: "unknown", reason: "candidate_git_publication_unknown" },
		],
	] as const)(
		"classifies a post-send result: %s",
		async (_scenario, body, expected) => {
			const input = sendInput();
			const fetcher: typeof fetch = async (_url, init) => {
				if (init?.method === "GET") return advertisement(input.expectedOldOid);
				if (body === null) throw new Error(input.authorization);
				return new Response(body + "0000", {
					headers: { "Content-Type": "application/x-git-receive-pack-result" },
				});
			};
			expect(await sendCandidateCommit({ ...input, fetcher })).toEqual(
				expected,
			);
		},
	);
});

describe("standard Git receiver interoperability", () => {
	it("accepts the explicit pack and rejects a branch race without force", async () => {
		const scratch = await mkdtemp(join(tmpdir(), "candidate-git-")),
			seed = join(scratch, "seed"),
			bare = join(scratch, "git/fixture/candidate.git");
		const cli = (cwd: string, args: string[], input?: string | Uint8Array) =>
			execFileSync("git", ["-C", cwd, ...args], {
				input,
				encoding: "utf8",
				stdio: ["pipe", "pipe", "pipe"],
			}).trim();
		try {
			await mkdir(seed);
			cli(seed, ["init", "-b", "main"]);
			cli(seed, ["config", "user.name", "Fixture"]);
			cli(seed, ["config", "user.email", "fixture@example.test"]);
			cli(seed, ["config", "commit.gpgsign", "false"]);
			await writeFile(join(seed, "selected.txt"), "before\n");
			await writeFile(join(seed, "untouched.txt"), "unchanged\n");
			cli(seed, ["add", "--", "selected.txt", "untouched.txt"]);
			cli(seed, ["commit", "-m", "Fictional base"]);
			await mkdir(join(scratch, "git/fixture"), { recursive: true });
			execFileSync("git", ["clone", "--bare", seed, bare], { stdio: "pipe" });
			cli(bare, ["config", "http.receivepack", "true"]);
			const base = cli(seed, ["rev-parse", "HEAD"]),
				tree = cli(seed, ["rev-parse", "HEAD^{tree}"]),
				blob = cli(seed, ["rev-parse", "HEAD:selected.txt"]);
			const readTree = async (oid: string): Promise<ArtifactsTreeEntry[]> =>
				cli(seed, ["ls-tree", oid])
					.split("\n")
					.map((line) => {
						const match = /^(\d+) (\w+) ([a-f0-9]{40})\t(.+)$/.exec(line)!;
						return {
							mode: match[1]!,
							type: match[2] as "blob",
							hash: match[3]!,
							name: match[4]!,
						};
					});
			const built = await buildCandidateCommit({
				baseCommitOid: base,
				baseTreeOid: tree,
				frozenFiles: { "selected.txt": "after\n" },
				selectedEntries: [
					{ path: "selected.txt", blobRevision: blob, bytes: 7 },
				],
				commitRecipe: recipe,
				readTree,
				deadlineAt: Date.now() + 30_000,
			});
			const fetcher: typeof fetch = async (url, init = {}) => {
				const target = new URL(String(url)),
					body = init.body
						? Buffer.from(init.body as Uint8Array)
						: Buffer.alloc(0);
				const output = execFileSync("git", ["http-backend"], {
					input: body,
					timeout: 5_000,
					env: {
						PATH: process.env.PATH,
						GIT_PROJECT_ROOT: scratch,
						GIT_HTTP_EXPORT_ALL: "1",
						REQUEST_METHOD: init.method ?? "GET",
						PATH_INFO: target.pathname,
						QUERY_STRING: target.search.slice(1),
						CONTENT_TYPE: new Headers(init.headers).get("Content-Type") ?? "",
						CONTENT_LENGTH: String(body.length),
						REMOTE_USER: "fixture",
					},
					stdio: ["pipe", "pipe", "pipe"],
				});
				const split = output.indexOf("\r\n\r\n"),
					headers = new Headers();
				for (const line of output.subarray(0, split).toString().split("\r\n")) {
					const colon = line.indexOf(":");
					if (colon > 0)
						headers.set(line.slice(0, colon), line.slice(colon + 1).trim());
				}
				return new Response(output.subarray(split + 4), {
					status: Number(headers.get("Status")?.slice(0, 3) ?? 200),
					headers,
				});
			};
			const request = {
				remote,
				targetRef: "refs/heads/main",
				expectedOldOid: base,
				commitOid: built.commitOid,
				pack: built.pack,
				authorization: "Bearer fixture-private",
				fetcher,
				deadlineAt: Date.now() + 30_000,
				beforePost: async () => {},
			};
			expect(await sendCandidateCommit(request)).toEqual({
				kind: "acknowledged",
				ref: request.targetRef,
				oldOid: base,
				newOid: built.commitOid,
			});
			expect(cli(bare, ["rev-parse", "main"])).toBe(built.commitOid);
			expect(cli(bare, ["show", "main:selected.txt"])).toBe("after");
			expect(cli(bare, ["diff", "--name-only", base, "main"])).toBe(
				"selected.txt",
			);
			cli(bare, ["update-ref", "refs/heads/main", base]);
			const other = cli(
				bare,
				[
					"-c",
					"user.name=Fixture",
					"-c",
					"user.email=fixture@example.test",
					"commit-tree",
					tree,
					"-p",
					base,
				],
				"Another writer\n",
			);
			expect(
				await sendCandidateCommit({
					...request,
					deadlineAt: Date.now() + 30_000,
					beforePost: async () => {
						cli(bare, ["update-ref", "refs/heads/main", other]);
					},
				}),
			).toMatchObject({ kind: "rejected" });
			expect(cli(bare, ["rev-parse", "main"])).toBe(other);
		} finally {
			await rm(scratch, { recursive: true, force: true });
		}
	});
});
