import { constants } from "node:fs";
import { access, lstat, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";

/**
 * The macOS sandbox for commands a tedi runs under its Mac owner's "own
 * checkout" switch. It differs from the one-command checkout isolation in one
 * way that matters: these commands need no approval each, so the sandbox has
 * to hold against a command written to get out of it.
 *
 * A sandbox rule cannot stop native code from asking the kernel for the
 * environment of the owner's other programs, where tokens live. So nothing in
 * the checkout may run as native code: only the programs listed here start,
 * no library loads from a writable folder, and Bun runs without its code
 * generator, which also turns off its native calls. Interpreters that can
 * make such calls (Python, Perl, Ruby, Node.js) are left out for that reason.
 */

const LAUNCHER = "/usr/bin/sandbox-exec";
const TOOLS = "/Library/Developer/CommandLineTools/usr";

/** Programs of macOS itself that start inside the sandbox. */
const SYSTEM_PROGRAMS = [
	..."[ bash cat chmod cp date dd echo expr hostname ln ls mkdir mv pwd realpath rm rmdir sh sleep test"
		.split(" ")
		.map((name) => `/bin/${name}`),
	..."awk base64 basename bc bunzip2 bzip2 cmp column comm cut diff dirname du env false file find fold getconf grep egrep fgrep gunzip gzip head hexdump id jq join less mkfifo mktemp more nl od paste patch printenv printf readlink rev sed seq sort split stat sum sw_vers tail tar tee time touch tr true tsort uname uniq unzip wc which xargs xxd yes zcat zip"
		.split(" ")
		.map((name) => `/usr/bin/${name}`),
	"/usr/bin/bsdtar",
	"/usr/bin/cksum",
	"/sbin/md5",
	"/sbin/sha256sum",
	`${TOOLS}/bin/git`,
	`${TOOLS}/bin/make`,
	`${TOOLS}/bin/gnumake`,
];

const SYSCTL_NAMES = [
	"kern.argmax",
	"kern.boottime",
	"kern.hostname",
	"kern.maxfilesperproc",
	"kern.ngroups",
	"kern.osproductversion",
	"kern.osrelease",
	"kern.ostype",
	"kern.osvariant_status",
	"kern.osversion",
	"kern.secure_kernel",
	"kern.usrstack64",
	"kern.version",
	"vm.loadavg",
];

export type AttemptSandboxPlaces = {
	/** The registration folder of the workspace; holds everything below. */
	directory: string;
	/** The checkout the runner prepared, without links. */
	checkout: string;
};

export const attemptTemp = (directory: string) => join(directory, "tmp");
export const attemptPrograms = (directory: string) => join(directory, "bin");
export const attemptGitDirectory = (directory: string) =>
	join(attemptTemp(directory), "git");

const text = (value: string) => {
	// A quote or a line break would end the string inside the policy.
	if (/["\\\n\r]/.test(value))
		throw new Error("The checkout path has characters a sandbox cannot name");
	return `"${value}"`;
};
const pattern = (value: string) =>
	text(value) && value.replace(/[.*+?^${}()|[\]]/g, "\\$&");

/** A Mac's disk treats `A` and `a` as one name, also for a folder made later. */
const anyCase = (value: string) =>
	pattern(value).replace(
		/[a-z]/gi,
		(letter) => `[${letter.toLowerCase()}${letter.toUpperCase()}]`,
	);

/** The one name that only processes of this workspace's sandbox may look up. */
export const attemptSandboxName = (directory: string) =>
	`dev.tedix.attempt-checkout.${directory.split(sep).at(-1)}`;

function ancestors(path: string): string[] {
	const parents: string[] = [];
	for (let at = dirname(path); at !== sep; at = dirname(at)) parents.push(at);
	return parents;
}

/** The read-only object folders a checkout's Git data is spread over. */
export async function gitObjectFolders(objects: string): Promise<string[]> {
	const found: string[] = [];
	const visit = async (folder: string) => {
		const path = await realpath(folder);
		if (found.includes(path) || found.length >= 8) return;
		found.push(path);
		const linked = await readFile(
			join(path, "info", "alternates"),
			"utf8",
		).catch(() => "");
		for (const line of linked.split("\n"))
			if (line && !line.startsWith("#"))
				await visit(line.startsWith(sep) ? line : join(path, line));
	};
	await visit(objects);
	return found;
}

/**
 * The compiled TypeScript checker the runner installed with the checkout's
 * dependencies. The dependency folder is read-only in the sandbox, so this
 * program is as fixed as the system's own.
 */
async function typeScriptProgram(checkout: string) {
	const packageFolder = await realpath(
		join(checkout, "node_modules", "typescript"),
	).catch(() => undefined);
	if (!packageFolder) return;
	const program = await realpath(
		join(
			packageFolder,
			"..",
			"@typescript",
			`typescript-${process.platform}-${process.arch}`,
			"lib",
			"tsc",
		),
	).catch(() => undefined);
	return program?.startsWith(join(checkout, "node_modules") + sep) &&
		(await lstat(program)).isFile()
		? program
		: undefined;
}

const isScript = async (path: string) =>
	(await Bun.file(path)
		.slice(0, 2)
		.text()
		.catch(() => "")) === "#!";

/**
 * The scripts that installed packages offer as commands. Only text with a
 * `#!` line counts: a compiled program from a package does not start.
 */
async function packageCommands(checkout: string): Promise<string[]> {
	const found = new Set<string>();
	for (const depth of ["", "*/", "*/*/"])
		for await (const link of new Bun.Glob(`${depth}node_modules/.bin/*`).scan({
			cwd: checkout,
			dot: true,
			onlyFiles: false,
		})) {
			const path = await realpath(join(checkout, link)).catch(() => undefined);
			if (
				path?.startsWith(checkout + sep) &&
				path.slice(checkout.length).includes(`${sep}node_modules${sep}`) &&
				!found.has(path) &&
				(await isScript(path))
			)
				found.add(path);
		}
	return [...found];
}

/** The checkout's own Git hooks, which the sandbox cannot change either. */
async function hookScripts(hooks: string | undefined): Promise<string[]> {
	if (!hooks) return [];
	const found: string[] = [];
	for (const name of await readdir(hooks).catch(() => [])) {
		const path = join(hooks, name);
		if ((await lstat(path)).isFile() && (await isScript(path)))
			found.push(path);
	}
	return found;
}

export async function attemptSandbox(
	{ directory, checkout }: AttemptSandboxPlaces,
	options: {
		bun?: string;
		hooks?: string;
		objects: string[];
		identity: Record<string, string>;
	},
) {
	const unavailable =
		"This Mac cannot run commands in the checkout sandbox; ask for approval instead";
	if (process.platform !== "darwin") throw new Error(unavailable);
	for (const program of [LAUNCHER, `${TOOLS}/bin/git`])
		await access(program, constants.X_OK).catch(() => {
			throw new Error(unavailable);
		});
	const temp = attemptTemp(directory);
	const bin = attemptPrograms(directory);
	const checker = await typeScriptProgram(checkout);
	const programs = [
		...SYSTEM_PROGRAMS,
		join(bin, "git"),
		...(options.bun ? [options.bun] : []),
		...(checker ? [checker] : []),
		...(await packageCommands(checkout)),
		...(await hookScripts(options.hooks)),
	];
	const literals = (paths: string[]) =>
		paths.map((path) => `(literal ${text(path)})`).join(" ");
	const subpaths = (paths: string[]) =>
		paths.map((path) => `(subpath ${text(path)})`).join(" ");
	const policy = `(version 1)
(deny default)
(allow process-fork)
(allow process-exec ${literals(programs)} ${subpaths([`${TOOLS}/libexec/git-core`])})
(allow process-info* (target same-sandbox))
(allow signal (target same-sandbox))
(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name-prefix "machdep.cpu.")
  ${SYSCTL_NAMES.map((name) => `(sysctl-name "${name}")`).join(" ")})
(allow mach-lookup (global-name ${text(attemptSandboxName(directory))}))
(allow file-read-metadata ${literals([
		"/private",
		"/private/var",
		"/var",
		"/tmp",
		"/etc",
		"/dev",
		...new Set(
			[checkout, temp, ...options.objects, options.bun ?? sep].flatMap(
				ancestors,
			),
		),
	])})
(allow file-read* (literal "/")
  ${literals(["/dev/null", "/dev/zero", "/dev/random", "/dev/urandom"])}
  ${subpaths([
		"/dev/fd",
		"/bin",
		"/sbin",
		"/usr/bin",
		"/usr/lib",
		"/usr/libexec",
		"/usr/share",
		"/System/Library",
		"/System/Volumes/Preboot/Cryptexes/OS",
		"/Library/Developer/CommandLineTools",
		"/private/var/select",
		checkout,
		temp,
		bin,
		...options.objects,
	])}
  ${options.bun ? literals([options.bun]) : ""})
(allow file-write* ${subpaths([checkout, temp])} (literal "/dev/null"))
(allow file-write-data (subpath "/dev/fd"))
(deny file-write* ${subpaths([join(checkout, ".git")])}
  (regex #"^${pattern(checkout)}/(.*/)?${anyCase("node_modules")}(/|$)")
  ${options.hooks ? `(regex #"^${pattern(checkout)}/${anyCase(relative(checkout, options.hooks))}(/|$)")` : ""})
(deny file-write-setugid)
(deny dynamic-code-generation)
(deny file-map-executable ${subpaths([checkout, temp])})
${checker ? `(allow file-map-executable (literal ${text(checker)}))` : ""}
(deny network*)
`;
	return {
		launcher: LAUNCHER,
		args: ["-p", policy],
		env: {
			...options.identity,
			HOME: temp,
			TMPDIR: temp,
			PATH: `${bin}:/usr/bin:/bin:/sbin`,
			LANG: "en_US.UTF-8",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_TERMINAL_PROMPT: "0",
			BUN_JSC_useJIT: "0",
			BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
			DO_NOT_TRACK: "1",
			TEDIX_ASSIGNED_CHECKOUT: checkout,
		} as NodeJS.ProcessEnv,
	};
}
