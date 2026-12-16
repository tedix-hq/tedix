import { statSync } from "node:fs";
import { laneCommand } from "./lane-command";
import { CLI_VERSION, IS_STANDALONE_BUILD } from "./shared";

const VERSION_TIMEOUT_MS = 10_000;

interface SemVer {
	major: string;
	minor: string;
	patch: string;
	prerelease: string[];
}

export function parseSemVer(version: string): SemVer {
	const match =
		/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(
			version,
		);
	if (!match) throw new Error(`Invalid Tedix CLI version: ${version}`);
	return {
		major: match[1]!,
		minor: match[2]!,
		patch: match[3]!,
		prerelease: match[4]?.split(".") ?? [],
	};
}

function compareNumericIdentifiers(left: string, right: string): number {
	if (left.length !== right.length) return left.length < right.length ? -1 : 1;
	return left === right ? 0 : left < right ? -1 : 1;
}

export function compareVersions(
	leftVersion: string,
	rightVersion: string,
): number {
	const left = parseSemVer(leftVersion);
	const right = parseSemVer(rightVersion);
	for (const field of ["major", "minor", "patch"] as const) {
		const comparison = compareNumericIdentifiers(left[field], right[field]);
		if (comparison !== 0) return comparison;
	}
	if (left.prerelease.length === 0 || right.prerelease.length === 0) {
		return left.prerelease.length === right.prerelease.length
			? 0
			: left.prerelease.length === 0
				? 1
				: -1;
	}
	for (
		let index = 0;
		index < Math.max(left.prerelease.length, right.prerelease.length);
		index++
	) {
		const leftPart = left.prerelease[index];
		const rightPart = right.prerelease[index];
		if (leftPart === undefined || rightPart === undefined) {
			return leftPart === rightPart ? 0 : leftPart === undefined ? -1 : 1;
		}
		if (leftPart === rightPart) continue;
		const leftNumeric = /^\d+$/.test(leftPart);
		const rightNumeric = /^\d+$/.test(rightPart);
		if (leftNumeric && rightNumeric) {
			return compareNumericIdentifiers(leftPart, rightPart);
		}
		if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
		return leftPart < rightPart ? -1 : 1;
	}
	return 0;
}

/**
 * Returns a check that reports the installed version once the binary this
 * process started from has been replaced by a newer one. A running process
 * keeps executing the binary it started with, so a runner asks this to learn
 * when to restart. The binary is asked for its version on the first check and
 * then only when the file changes; a failed read is tried again.
 */
export function newerInstalledVersion({
	installPath = process.execPath,
	standalone = IS_STANDALONE_BUILD,
	current = CLI_VERSION,
	readVersion = async (path: string) =>
		(
			await laneCommand(path, ["--version"], {
				encoding: "utf8",
				timeout: VERSION_TIMEOUT_MS,
			})
		).stdout,
}: {
	installPath?: string;
	standalone?: boolean;
	current?: string;
	readVersion?: (path: string) => string | Promise<string>;
} = {}): () => Promise<string | undefined> {
	let seen: string | undefined;
	let newer: string | undefined;
	return async () => {
		if (!standalone) return;
		try {
			const stat = statSync(installPath);
			const stamp = `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
			if (stamp === seen) return newer;
			const version = (await readVersion(installPath)).trim();
			newer = compareVersions(version, current) > 0 ? version : undefined;
			seen = stamp;
		} catch {
			// Mid-update or unreadable: the next check reads it again.
		}
		return newer;
	};
}
