import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { detachedGitEnv } from "./oss/git-env.ts";
import { runtimeImportSpecifiers } from "./runtime-import-specifiers.mjs";

/**
 * The files one lint has already found clean, so a push reads only what changed.
 *
 * Only for a lint that judges each file from its path and content alone, plus
 * `policy`: every other input of the verdict (rules, tokens, export maps). An
 * entry is a path with its Git blob, taken from the index for files whose
 * working copy matches it; an edited or untracked file is never known. The
 * store is named for the scanner's code, its imports and the policy, so a
 * changed rule starts from nothing. A finding is never stored.
 */
export interface CleanFiles {
	/** True when this exact file already passed; it then exists and is tracked. */
	has(path: string): boolean;
	/** Records that the file, as read in this run, has no finding if the bytes match the index. */
	add(path: string, bytes: Uint8Array): void;
	save(): void;
}

const KEEP_ENTRIES = 60_000;
const STALE_STORE_MS = 7 * 24 * 60 * 60_000;
const NOTHING_KNOWN: CleanFiles = {
	has: () => false,
	add: () => {},
	save: () => {},
};

function git(root: string, ...args: string[]): string {
	const result = spawnSync("git", args, {
		cwd: root,
		encoding: "utf8",
		env: detachedGitEnv(),
		maxBuffer: 64 * 1024 * 1024,
	});
	if (result.status !== 0)
		throw new Error(result.stderr || `git ${args[0]} failed`);
	return result.stdout;
}

/** Git blob IDs of every tracked regular file whose working copy matches the index. */
function indexedFiles(root: string): Map<string, string> {
	const entries = new Map<string, string>();
	for (const line of git(root, "ls-files", "--stage", "-z").split("\0")) {
		const match = /^100\d{3} ([a-f0-9]{40}|[a-f0-9]{64}) 0\t([^]+)$/.exec(line);
		if (match) entries.set(match[2]!, match[1]!);
	}
	for (const path of git(root, "diff-files", "--name-only", "-z").split("\0"))
		entries.delete(path);
	return entries;
}

const tryRead = (path: string): string | undefined => {
	try {
		return statSync(path).isFile() ? readFileSync(path, "utf8") : undefined;
	} catch {
		return undefined;
	}
};

/** Everything that decides a verdict besides the file: code, parser versions, policy. */
function fingerprint(root: string, scanner: string, policy: string): string {
	const hash = new Bun.CryptoHasher("sha256")
		.update(Bun.version)
		.update(readFileSync(new URL(import.meta.url)))
		.update(policy);
	const queue = [fileURLToPath(scanner)];
	const seen = new Set(queue);
	for (let file = queue.shift(); file; file = queue.shift()) {
		const source = readFileSync(file, "utf8");
		hash.update(`\0${relative(root, file)}\0${source}`);
		// A specifier quoted in a comment may resolve to nothing; a real import
		// that did would have stopped the scanner before it got here.
		for (const specifier of runtimeImportSpecifiers(source)) {
			if (!specifier.startsWith(".")) {
				const name = specifier
					.split("/")
					.slice(0, specifier[0] === "@" ? 2 : 1)
					.join("/");
				const manifest = tryRead(
					join(root, "node_modules", name, "package.json"),
				);
				if (manifest) hash.update(`\0${name}\0${manifest}`);
				continue;
			}
			const base = resolve(dirname(file), specifier);
			const target = [base, `${base}.ts`, `${base}.mjs`].find(
				(path) => tryRead(path) !== undefined,
			);
			if (target && !seen.has(target)) {
				seen.add(target);
				queue.push(target);
			}
		}
	}
	return hash.digest("hex").slice(0, 16);
}

export function openCleanFiles(options: {
	root: string;
	name: string;
	/** The `import.meta.url` of the module that holds the rules. */
	scanner: string;
	policy?: string;
}): CleanFiles {
	const { root, name, scanner, policy = "" } = options;
	let folder: string;
	let indexed: Map<string, string>;
	try {
		folder = resolve(
			root,
			git(root, "rev-parse", "--git-common-dir").trim(),
			"lint-cache",
		);
		indexed = indexedFiles(root);
	} catch {
		// Outside a Git checkout nothing identifies a file's content.
		return NOTHING_KNOWN;
	}
	const store = `${name}-${fingerprint(root, scanner, policy)}.txt`;
	const known = new Set((tryRead(join(folder, store)) ?? "").split("\n"));
	const current = new Set<string>();
	let added = false;
	return {
		has(path) {
			const blob = indexed.get(path);
			if (!blob) return false;
			const entry = blob + " " + path;
			if (!known.has(entry)) return false;
			current.add(entry);
			return true;
		},
		add(path, bytes) {
			const blob = indexed.get(path);
			if (!blob) return;
			// Git hashes a blob header followed by its raw bytes. Use the
			// scanner's read because the working copy can change at any point.
			const inspectedBlob = new Bun.CryptoHasher(
				blob.length === 64 ? "sha256" : "sha1",
			)
				.update("blob " + bytes.byteLength + "\0")
				.update(bytes)
				.digest("hex");
			if (inspectedBlob !== blob) return;
			current.add(blob + " " + path);
			added = true;
		},
		save() {
			if (!added) return;
			// Other worktrees share the store; keep their entries while it is small.
			const kept =
				known.size + current.size <= KEEP_ENTRIES
					? new Set([...known, ...current])
					: current;
			try {
				mkdirSync(folder, { recursive: true });
				const temporary = join(folder, `${store}.${process.pid}.tmp`);
				writeFileSync(temporary, [...kept].filter(Boolean).join("\n"));
				renameSync(temporary, join(folder, store));
				for (const file of readdirSync(folder)) {
					const path = join(folder, file);
					if (
						file.startsWith(`${name}-`) &&
						Date.now() - statSync(path).mtimeMs > STALE_STORE_MS
					)
						rmSync(path, { force: true });
				}
			} catch {
				// The store only saves time; a read-only common dir scans in full.
			}
		},
	};
}
