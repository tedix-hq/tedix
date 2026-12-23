import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { detachedGitEnv } from "./oss/git-env.ts";

const TEXT_EXTENSIONS = new Set([
	".astro",
	".cjs",
	".css",
	".cts",
	".js",
	".json",
	".jsonc",
	".jsx",
	".md",
	".mjs",
	".mts",
	".sh",
	".ts",
	".tsx",
	".txt",
	".yaml",
	".yml",
]);

export function gitLsFiles(): string[] {
	const result = spawnSync("git", ["ls-files"], {
		encoding: "utf8",
		env: detachedGitEnv(),
	});
	if (result.status !== 0) {
		throw new Error(result.stderr || "git ls-files failed");
	}
	return result.stdout.split("\n").filter(Boolean).sort();
}

function extension(path: string): string {
	const dot = path.lastIndexOf(".");
	return dot === -1 ? "" : path.slice(dot);
}

function isTextFile(path: string): boolean {
	return TEXT_EXTENSIONS.has(extension(path));
}

export function readText(path: string): string | null {
	if (!isTextFile(path)) return null;
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
}

export function lineNumber(text: string, index: number): number {
	let line = 1;
	for (let i = 0; i < index; i += 1) {
		if (text.charCodeAt(i) === 10) line += 1;
	}
	return line;
}
