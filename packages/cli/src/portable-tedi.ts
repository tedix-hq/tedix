import { createHash, randomUUID } from "node:crypto";
import { link, mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	PortableTediManifestSchema,
	type PortableTediManifest,
} from "@tedix/api-contract/schemas/portable-tedi";
import {
	readPortableTediBundle,
	stableSnapshot,
	writePortableTediBundle,
} from "./portable-tedi-bundle";
import type {
	PortableTediDestination,
	PortableTediSource,
	Section,
} from "./portable-tedi-gateway";
import {
	gitBearerEnv,
	REMOTE_GIT_LOOKUP_TIMEOUT_MS,
	REMOTE_GIT_TRANSFER_TIMEOUT_MS,
	rejectCredentialHistory,
	runGit,
} from "./portable-tedi-git";

export async function exportPortableTedi(options: {
	tediId: string;
	outputPath: string;
	source: PortableTediSource;
}): Promise<{
	bundlePath: string;
	sourceHead: string | null;
	snapshotRows: number;
}> {
	const outputPath = resolve(options.outputPath);
	const access = await options.source.gitAccess(options.tediId);
	const scratch = await mkdtemp(join(tmpdir(), "tedix-portable-"));
	const repoDir = join(scratch, "repo");
	const verificationDir = join(scratch, "verification");
	const bundlePath = `${outputPath}.pending-${randomUUID()}`;
	try {
		let sourceHead: string | null = null;
		if (access.repoFound) {
			await runGit(["clone", "--no-single-branch", access.remote, repoDir], {
				token: access.token,
				env: gitBearerEnv(access.token),
				timeoutMs: REMOTE_GIT_TRANSFER_TIMEOUT_MS,
			});
			// A newly created Artifacts repo can have no commits yet.
			const refs = await runGit(["-C", repoDir, "show-ref"], {
				allowEmptyRefs: true,
			});
			if (refs) {
				sourceHead = await runGit([
					"-C",
					repoDir,
					"rev-parse",
					"refs/remotes/origin/main",
				]);
				await runGit(["-C", repoDir, "checkout", "--detach", sourceHead]);
			}
			await rejectCredentialHistory(repoDir);
		} else {
			await mkdir(repoDir);
			await runGit(["-C", repoDir, "init", "-b", "main"]);
		}
		const snapshot = await stableSnapshot(
			options.source,
			access,
			options.tediId,
		);
		const manifest: PortableTediManifest = PortableTediManifestSchema.parse({
			format: "tedix-tedi-git-bundle",
			version: 1,
			exportedAt: new Date().toISOString(),
			sourceTediId: options.tediId,
			identity: access.identity,
			bindings: access.bindings,
			artifacts: { defaultBranch: "main", head: sourceHead },
			files: snapshot.entries,
		});
		await writePortableTediBundle(
			repoDir,
			bundlePath,
			verificationDir,
			manifest,
			snapshot.files,
		);
		await link(bundlePath, outputPath);
		return {
			bundlePath: outputPath,
			sourceHead,
			snapshotRows: Object.values(snapshot.entries).reduce(
				(sum, entry) => sum + entry.count,
				0,
			),
		};
	} finally {
		await rm(scratch, { recursive: true, force: true });
		await rm(bundlePath, { force: true });
	}
}

/** Verify everything locally before creating a paused destination tedi. */
export async function importPortableTedi(options: {
	bundlePath: string;
	destinationSlug: string;
	destination: PortableTediDestination;
}): Promise<{
	tediId: string;
	sourceHead: string | null;
	importedRows: number;
	gitRestored: boolean;
	status: "paused";
}> {
	const scratch = await mkdtemp(join(tmpdir(), "tedix-portable-import-"));
	const repoDir = join(scratch, "repo");
	let destinationId: string | null = null;
	try {
		const parsed = await readPortableTediBundle(
			resolve(options.bundlePath),
			repoDir,
		);
		const sourceHead = parsed.manifest.artifacts.head;
		const ordered: Array<{
			section: Section | "skillLinks";
			rows: unknown[];
		}> = [
			{ section: "memoryDomains", rows: parsed.rows.memoryDomains },
			{ section: "memoryFacts", rows: parsed.rows.memoryFacts },
			{ section: "memoryEdges", rows: parsed.rows.memoryEdges },
			{ section: "skills", rows: parsed.rows.skills },
			{ section: "rationale", rows: parsed.rows.rationale },
			{ section: "skillLinks", rows: parsed.rows.skills },
		];
		const maxRequestBytes = 32 * 1024 * 1024;
		for (const { rows } of ordered) {
			for (const row of rows) {
				if (Buffer.byteLength(JSON.stringify(row)) > maxRequestBytes - 128) {
					throw new Error("Portable snapshot row exceeds the import limit");
				}
			}
		}
		const access = await options.destination.begin(
			parsed.manifest,
			options.destinationSlug,
		);
		destinationId = access.tediId;
		const expectedDigest = createHash("sha256")
			.update(JSON.stringify(parsed.manifest))
			.digest("hex");
		if (access.manifestSha256 !== expectedDigest) {
			throw new Error("Portable import manifest digest mismatch");
		}
		for (const { section, rows } of ordered) {
			for (let start = 0; start < rows.length;) {
				let end = Math.min(start + 100, rows.length);
				while (
					end > start + 1 &&
					Buffer.byteLength(
						JSON.stringify({ section, rows: rows.slice(start, end) }),
					) >
						16 * 1024 * 1024
				) {
					end = start + Math.ceil((end - start) / 2);
				}
				await options.destination.upload({
					access,
					section,
					rows: rows.slice(start, end),
				});
				start = end;
			}
		}
		if (sourceHead) {
			await runGit([
				"-C",
				repoDir,
				"remote",
				"add",
				"destination",
				access.git.remote,
			]);
			await runGit(
				["-C", repoDir, "push", "destination", `${sourceHead}:refs/heads/main`],
				{
					token: access.git.token,
					env: gitBearerEnv(access.git.token),
					timeoutMs: REMOTE_GIT_TRANSFER_TIMEOUT_MS,
				},
			);
			const observed = await runGit(
				["-C", repoDir, "ls-remote", "destination", "refs/heads/main"],
				{
					token: access.git.token,
					env: gitBearerEnv(access.git.token),
					timeoutMs: REMOTE_GIT_LOOKUP_TIMEOUT_MS,
				},
			);
			if (!observed.startsWith(`${sourceHead}\trefs/heads/main`)) {
				throw new Error("Portable destination Git head mismatch");
			}
		}
		await options.destination.verify({
			tediId: access.tediId,
			manifest: parsed.manifest,
		});
		return {
			tediId: access.tediId,
			sourceHead,
			importedRows: Object.values(parsed.manifest.files).reduce(
				(sum, entry) => sum + entry.count,
				0,
			),
			gitRestored: Boolean(sourceHead),
			status: "paused",
		};
	} catch (error) {
		if (destinationId) {
			throw new Error(
				`Portable import into paused tedi ${destinationId} failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		throw error;
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}
