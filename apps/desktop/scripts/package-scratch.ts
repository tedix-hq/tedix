import {
	lstatSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

const marker = ".tedix-package-owner";
const ownedName = /^tedix-(?:desktop|local)-package-[A-Za-z0-9]{6}$/;

function abandoned(path: string, cutoff: number) {
	const dir = lstatSync(path);
	if (
		!dir.isDirectory() ||
		dir.uid !== process.getuid?.() ||
		dir.mtimeMs > cutoff
	)
		return false;
	const file = join(path, marker);
	const stat = lstatSync(file);
	if (
		!stat.isFile() ||
		stat.uid !== dir.uid ||
		stat.size > 512 ||
		stat.mtimeMs > cutoff
	)
		return false;
	const owner = JSON.parse(readFileSync(file, "utf8"));
	if (
		owner.version !== 1 ||
		owner.name !== basename(path) ||
		!Number.isSafeInteger(owner.pid) ||
		owner.pid < 1
	)
		return false;
	try {
		process.kill(owner.pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

export function packageScratch(kind: "local" | "desktop", root = tmpdir()) {
	const hours = Number(process.env.TEDIX_PACKAGE_STALE_HOURS);
	const cutoff =
		Date.now() - (Number.isFinite(hours) && hours > 0 ? hours : 6) * 3_600_000;
	for (const name of readdirSync(root)) {
		if (!ownedName.test(name)) continue;
		const path = join(root, name);
		try {
			if (!abandoned(path, cutoff)) continue;
			// Only one concurrent packager can claim the orphan.
			const claimed = `${path}.removing-${randomUUID()}`;
			renameSync(path, claimed);
			rmSync(claimed, { recursive: true, force: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT")
				console.warn(`Skipped package cleanup for ${name}: ${error}`);
		}
	}
	const path = mkdtempSync(join(root, `tedix-${kind}-package-`));
	const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
	function cleanup() {
		process.off("exit", cleanup);
		for (const signal of signals) process.off(signal, stop);
		rmSync(path, { recursive: true, force: true });
	}
	function stop(signal: NodeJS.Signals) {
		cleanup();
		process.kill(process.pid, signal);
	}
	process.once("exit", cleanup);
	for (const signal of signals) process.once(signal, stop);
	writeFileSync(
		join(path, marker),
		JSON.stringify({ version: 1, name: basename(path), pid: process.pid }),
		{ flag: "wx", mode: 0o600 },
	);
	return { path, cleanup };
}
