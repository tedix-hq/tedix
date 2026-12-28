import {
	appendFileSync,
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { app } from "electron";
import { log } from "./log";
import { lastLine, localBin, loginShell, run, shellHasLocalBin } from "./shell";
import { sameRelease } from "./version";

/**
 * The app links `~/.local/bin/tedix` to a fixed place in its own data folder.
 * The place does not change between versions, because macOS remembers a
 * program's folder permissions by where the program is.
 */
export const link = join(localBin, "tedix");
/** A separately installed tool, kept here while the app's copy is linked. */
export const kept = `${link}.before-app`;
/** Tells the CLI that the file beside it is the app's copy. */
const MARKER = "managed-by-tedix-app";

const stagedFolder = () => join(app.getPath("userData"), "cli");
export const staged = () => join(stagedFolder(), "tedix");
/**
 * The app's other copy: the one in use before the last update or go back.
 * The person can swap the two with "Go back to version Y".
 */
export const other = () => `${staged()}.other-app`;

/** The copy inside the app, or the one `scripts/fetch-cli.ts` fetched for a run from source. */
export function bundled(): string | undefined {
	const path = app.isPackaged
		? join(process.resourcesPath, "cli", "tedix")
		: join(
				app.getAppPath(),
				"cli",
				process.platform === "linux" ? `linux-${process.arch}` : process.arch,
				"tedix",
			);
	return existsSync(path) ? path : undefined;
}

export async function versionOf(path: string): Promise<string> {
	const result = await run(path, ["--version"], { timeoutMs: 20_000 });
	const version = lastLine(result.output);
	return result.ok && /^\d+\.\d+\.\d+/.test(version) ? version : "";
}

export function linkedToApp(): boolean {
	try {
		return lstatSync(link).isSymbolicLink() && readlinkSync(link) === staged();
	} catch {
		return false;
	}
}

export function linkExists(): boolean {
	try {
		lstatSync(link);
		return true;
	} catch {
		return false;
	}
}

/** The line the CLI's own installer adds, so neither adds it twice. */
export function addPathLine(): void {
	if (shellHasLocalBin()) return;
	const shell = loginShell();
	const home = homedir();
	let profile: string;
	let line = `export PATH='${localBin.replaceAll("'", "'\\''")}':"$PATH"`;
	if (shell.endsWith("/zsh"))
		profile = join(process.env.ZDOTDIR || home, ".zshrc");
	else if (shell.endsWith("/bash"))
		profile = existsSync(join(home, ".bash_profile"))
			? join(home, ".bash_profile")
			: join(home, ".bashrc");
	else if (shell.endsWith("/fish")) {
		profile = join(
			process.env.XDG_CONFIG_HOME || join(home, ".config"),
			"fish",
			"config.fish",
		);
		line = `fish_add_path '${localBin.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
	} else return log(`cli: unknown shell, PATH line not added`);
	try {
		const text = existsSync(profile) ? readFileSync(profile, "utf8") : "";
		if (text.split("\n").includes(line)) return;
		mkdirSync(dirname(profile), { recursive: true });
		appendFileSync(profile, `\n# Added by the Tedix app\n${line}\n`);
		log(`cli: added ~/.local/bin to PATH in ${profile}`);
	} catch (error) {
		log(`cli: could not add the PATH line (${(error as Error).message})`);
	}
}

/** Points `~/.local/bin/tedix` at the app's copy, replacing it in one step. */
export function linkToApp(): void {
	mkdirSync(localBin, { recursive: true });
	rmSync(`${link}.app-link`, { force: true });
	symlinkSync(staged(), `${link}.app-link`);
	renameSync(`${link}.app-link`, link);
}

/**
 * Writes a new binary beside the one in use and checks that it starts as
 * version `want`. Keeps the copy in use as `tedix.other-app` before renaming
 * the new file over it.
 */
export async function install(bytes: Buffer, want: string): Promise<void> {
	mkdirSync(stagedFolder(), { recursive: true });
	const fresh = `${staged()}.new-${process.pid}`;
	try {
		// A fresh file, so nothing macOS attached to a download comes along.
		writeFileSync(fresh, bytes, { mode: 0o755 });
		chmodSync(fresh, 0o755);
		const got = await versionOf(fresh);
		if (!got || !sameRelease(got, want))
			throw new Error(
				`The new command-line tool did not start as version ${want}; the one in use was kept.`,
			);
		if (existsSync(staged())) {
			copyFileSync(staged(), `${other()}.new`);
			renameSync(`${other()}.new`, other());
		}
		renameSync(fresh, staged());
		writeFileSync(join(stagedFolder(), MARKER), "");
	} finally {
		rmSync(fresh, { force: true });
	}
}

/** Removes what earlier versions of the app left in the data folder. Run once. */
export function tidy(): void {
	for (const name of ["update-state.json", "update-state.json.before-clear"])
		rmSync(join(stagedFolder(), name), { force: true });
	const old = `${staged()}.previous-app`;
	if (existsSync(old) && !existsSync(other())) renameSync(old, other());
	rmSync(old, { force: true });
}
