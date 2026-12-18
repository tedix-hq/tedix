import { createHash } from "node:crypto";
import { lstat, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	PortableTediManifestSchema,
	type PortableTediManifest,
} from "@tedix/api-contract/schemas/portable-tedi";
import {
	parsePortableTediImportSnapshot,
	verifyPortableTediSnapshotFiles,
} from "@tedix/api-contract/utils/portable-tedi";
import { platformDomainForEnvironment } from "@tedix/tenant-directory";
import type {
	GitAccess,
	PortableTediSource,
	Section,
} from "./portable-tedi-gateway";
import { rejectCredentialHistory, runGit } from "./portable-tedi-git";

const PORTABLE_DIR = ".tedix-portable";
const PORTABLE_EXPORT_EMAIL = `portable-export@${platformDomainForEnvironment("production")}`;

const SECTIONS: ReadonlyArray<{ section: Section; path: string }> = [
	{ section: "memoryDomains", path: "snapshot/memory-domains.ndjson" },
	{ section: "memoryFacts", path: "snapshot/memory-facts.ndjson" },
	{ section: "memoryEdges", path: "snapshot/memory-edges.ndjson" },
	{ section: "skills", path: "snapshot/skills.ndjson" },
	{ section: "rationale", path: "snapshot/rationale.ndjson" },
];

async function snapshotSection(
	source: PortableTediSource,
	access: GitAccess,
	tediId: string,
	section: Section,
	retainBytes: boolean,
): Promise<{ bytes?: Uint8Array; sha256: string; count: number }> {
	const pages: string[] = [];
	let count = 0;
	let afterId: string | undefined;
	const result = (text: string) => {
		if (retainBytes) {
			const bytes = new TextEncoder().encode(text ? `${text}\n` : "");
			return {
				bytes,
				sha256: createHash("sha256").update(bytes).digest("hex"),
				count,
			};
		}
		const hash = createHash("sha256").update(text);
		if (text) hash.update("\n");
		return { sha256: hash.digest("hex"), count };
	};
	for (let pageNumber = 0; pageNumber < 10_000; pageNumber++) {
		const page = await source.readPage({ access, tediId, section, afterId });
		if (page.rowCount === 0) {
			if (page.nextAfterId || page.text) {
				throw new Error(`Invalid empty portable ${section} page`);
			}
			return result(pages.join("\n"));
		}
		if (!page.text || page.rowCount > 500) {
			throw new Error(`Invalid portable ${section} page`);
		}
		pages.push(page.text);
		count += page.rowCount;
		if (!page.nextAfterId) {
			return result(pages.join("\n"));
		}
		if (page.nextAfterId === afterId) {
			throw new Error(`Portable ${section} cursor did not advance`);
		}
		afterId = page.nextAfterId;
	}
	throw new Error(`Portable ${section} snapshot exceeded the page limit`);
}

async function snapshotAll(
	source: PortableTediSource,
	access: GitAccess,
	tediId: string,
	retainFiles: boolean,
) {
	const files: Record<string, Uint8Array> = {};
	const entries: Record<
		string,
		{ path: string; sha256: string; count: number }
	> = {};
	for (const { section, path } of SECTIONS) {
		const { bytes, sha256, count } = await snapshotSection(
			source,
			access,
			tediId,
			section,
			retainFiles,
		);
		if (bytes) files[path] = bytes;
		entries[section] = {
			path,
			sha256,
			count,
		};
	}
	return { files, entries };
}

/** A second complete read catches mutation during pagination; retry at the operator level. */
export async function stableSnapshot(
	source: PortableTediSource,
	access: GitAccess,
	tediId: string,
) {
	const first = await snapshotAll(source, access, tediId, true);
	const second = await snapshotAll(source, access, tediId, false);
	for (const { section } of SECTIONS) {
		if (first.entries[section]?.sha256 !== second.entries[section]?.sha256) {
			throw new Error(`Portable ${section} changed during export; retry`);
		}
	}
	return first;
}

export async function writePortableTediBundle(
	repoDir: string,
	bundlePath: string,
	verificationDir: string,
	manifest: PortableTediManifest,
	files: Record<string, Uint8Array>,
): Promise<void> {
	await verifyPortableTediSnapshotFiles(manifest, files);
	const sourceHead = manifest.artifacts.head;
	const payloadDir = join(repoDir, PORTABLE_DIR);
	try {
		await lstat(payloadDir);
		throw new Error(
			"Artifacts Git already contains a portable export directory",
		);
	} catch (error) {
		if (!(
			error instanceof Error &&
			"code" in error &&
			error.code === "ENOENT"
		)) {
			throw error;
		}
	}
	// Git's SHA-1 can take a second per pass over a large snapshot. fast-import
	// hashes it once, straight into a pack the bundle reuses; `git add` and
	// `git commit` hash a working-tree file three times and bundling once more.
	const message = "Portable tedi snapshot\n";
	const stream: Array<string | Uint8Array> = [
		`commit refs/heads/portable-export\ncommitter Tedix Portable Export <${PORTABLE_EXPORT_EMAIL}> ${Math.floor(Date.now() / 1000)} +0000\ndata ${message.length}\n${message}${sourceHead ? `from ${sourceHead}\n` : ""}`,
	];
	for (const [path, bytes] of [
		...Object.entries(files),
		[
			"manifest.json",
			new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`),
		] as const,
	]) {
		stream.push(
			`M 100644 inline ${PORTABLE_DIR}/${path}\ndata ${bytes.length}\n`,
			bytes,
			"\n",
		);
	}
	await runGit(
		[
			"-C",
			repoDir,
			"-c",
			"core.compression=1",
			"-c",
			"core.bigFileThreshold=1m",
			"-c",
			"fastimport.unpackLimit=0",
			"fast-import",
			"--quiet",
		],
		{ stdin: new Blob(stream) },
	);
	await runGit(["-C", repoDir, "update-ref", "HEAD", "portable-export"]);
	await mkdir(dirname(bundlePath), { recursive: true });
	await runGit([
		"-C",
		repoDir,
		"-c",
		"pack.compression=1",
		"bundle",
		"create",
		bundlePath,
		"--all",
	]);
	await runGit(["init", "-b", "main", verificationDir]);
	// Unbundling verifies and indexes the pack without the local clone protocol.
	// The payload bytes were already validated before Git stored them.
	await runGit(["-C", verificationDir, "bundle", "unbundle", bundlePath]);
}

async function readRegularFile(path: string): Promise<Uint8Array> {
	const info = await lstat(path);
	if (!info.isFile()) throw new Error("Portable bundle payload is not a file");
	return readFile(path);
}

export async function readPortableTediBundle(
	bundlePath: string,
	repoDir: string,
) {
	await runGit(["clone", "--no-single-branch", bundlePath, repoDir]);
	await runGit(["-C", repoDir, "bundle", "verify", bundlePath]);
	await rejectCredentialHistory(repoDir);
	const payloadDir = join(repoDir, PORTABLE_DIR);
	if (
		!(await lstat(payloadDir)).isDirectory() ||
		!(await lstat(join(payloadDir, "snapshot"))).isDirectory()
	) {
		throw new Error(
			"Portable bundle payload directories must be regular directories",
		);
	}
	const manifest = JSON.parse(
		new TextDecoder().decode(
			await readRegularFile(join(payloadDir, "manifest.json")),
		),
	) as unknown;
	const parsedManifest = PortableTediManifestSchema.parse(manifest);
	const files: Record<string, Uint8Array> = {};
	for (const { path } of Object.values(parsedManifest.files)) {
		files[path] = await readRegularFile(join(payloadDir, path));
	}
	const parsed = await parsePortableTediImportSnapshot(manifest, files);
	const sourceHead = parsed.manifest.artifacts.head;
	if (sourceHead) {
		await runGit([
			"-C",
			repoDir,
			"merge-base",
			"--is-ancestor",
			sourceHead,
			"HEAD",
		]);
	}
	return parsed;
}
