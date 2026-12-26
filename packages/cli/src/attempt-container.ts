import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MACHINE_CONTAINER_STEP } from "@tedix/api-contract/schemas/machine-grants";
import {
	CONTAINER_LABEL,
	CONTAINER_LIMITS,
	CONTAINER_WORK,
	dependencyImage,
	docker,
	dockerEnv,
	mustDocker,
	requireDocker,
	SandboxUnavailable,
	trustedGit,
} from "../../../scripts/dev/assigned-container";
import {
	protectedCheckoutPath,
	runnerGit,
	type SandboxedRun,
} from "./attempt-git";
import type { attemptSandbox } from "./attempt-sandbox";
import { runShellCommand } from "./lane-shell-command";

/**
 * Runs a tedi's Vite+ tests and its formatter. Both load native modules, which
 * the checkout's macOS sandbox refuses for a good reason (attempt-sandbox.ts),
 * so the whole command runs in the container of the publish checks instead, on
 * a copy of the checkout.
 *
 * This Mac's side only moves bytes. The copy is packed, and changed files are
 * unpacked, by programs inside the checkout's macOS sandbox: a link to an
 * owner's file is never followed on the way out, and nothing the container
 * returns can land where the tedi could not write by itself.
 */

/** The project offers this container when its main branch has the recipe. */
const RECIPE = "scripts/dev/assigned-container.ts";
/** A gigabyte of migration snapshots that only the migration generator reads. */
const LEFT_OUT = ":!packages/db/drizzle/*/snapshot.json";
const LOADED = "/tmp/.checkout-loaded";
const TAR = "/usr/bin/bsdtar";

const BESIDE =
	/^(?:cat|cd|echo|grep|head|ls|pwd|sed|set|sort|tail|true|uniq|wc)\b/;

/**
 * Whether a command is only Vite+ tests or formatting, with a folder change or
 * a filter around it. This picks the place that can run it and guards nothing:
 * both places hold any command. Others stay in the checkout itself, because
 * what they create or commit would be lost with the copy.
 */
export function needsContainer(command: string): boolean {
	const steps = command
		.replace(/'[^']*'|"[^"]*"/g, "text")
		.split(/&&|\|\||[;|\n]/)
		.map((step) => step.trim().replace(/^(?:\w+=\S*\s+)+/, ""))
		.filter(Boolean);
	return (
		steps.some((step) => MACHINE_CONTAINER_STEP.test(step)) &&
		steps.every(
			(step) => MACHINE_CONTAINER_STEP.test(step) || BESIDE.test(step),
		)
	);
}

/** The commit of main the checkout stands on, when that main has the recipe. */
export async function containerBase(
	checkout: string,
): Promise<string | undefined> {
	try {
		const base = await runnerGit(checkout, [
			"merge-base",
			"HEAD",
			"refs/remotes/origin/main",
		]);
		await runnerGit(checkout, ["cat-file", "-e", `${base}:${RECIPE}`]);
		return base;
	} catch {
		return;
	}
}

const images = new Map<string, Promise<string>>();

/**
 * Builds or finds the image for one commit of main. A build outlives the
 * command that asked for it, so the first one can finish at all.
 */
function commandImage(checkout: string, base: string): Promise<string> {
	const known = images.get(base);
	if (known) return known;
	const made = (async () => {
		await requireDocker();
		const stage = await mkdtemp(join(tmpdir(), "tedix-attempt-image-"));
		try {
			return await dependencyImage({
				git: trustedGit(checkout),
				base,
				stage,
				target: "command",
			});
		} finally {
			await rm(stage, { recursive: true, force: true });
		}
	})();
	images.set(base, made);
	made.catch(() => images.delete(base));
	return made;
}

type Program = [program: string, args: string[], env: NodeJS.ProcessEnv];

/** Sends one program's output into another without holding it in memory. */
async function pipe(from: Program, input: string, to: Program): Promise<void> {
	const start = ([program, args, env]: Program) =>
		spawn(program, args, { cwd: "/", env, stdio: "pipe" });
	const source = start(from);
	const sink = start(to);
	const ended = (child: typeof source, other: typeof source) =>
		new Promise<string | undefined>((resolve) => {
			let stderr = "";
			const fail = (reason: string) => {
				// The other side would wait on its half of the pipe for ever.
				other.kill("SIGKILL");
				resolve(reason);
			};
			child.stdin.on("error", () => {});
			child.stderr.setEncoding("utf8").on("data", (text: string) => {
				stderr = (stderr + text).slice(-500);
			});
			child.on("error", (error) => fail(error.message));
			child.on("close", (status, signal) =>
				status === 0
					? resolve(undefined)
					: fail(stderr.trim() || (signal ? "" : `exit code ${status}`)),
			);
		});
	const ends = Promise.all([ended(source, sink), ended(sink, source)]);
	sink.stdout.resume();
	source.stdout.pipe(sink.stdin);
	source.stdin.end(input);
	const failed = (await ends).filter((reason) => reason !== undefined);
	if (failed.length)
		throw new SandboxUnavailable(
			`The files could not be copied: ${failed.filter(Boolean).join("; ") || "a copy program was stopped"}`,
		);
}

const names = (output: Buffer) =>
	output.toString("utf8").split("\0").filter(Boolean);

export async function runInContainer(
	command: string,
	options: {
		checkout: string;
		base: string;
		/** The checkout's macOS sandbox, for everything that touches its files. */
		isolation: Awaited<ReturnType<typeof attemptSandbox>>;
		run: SandboxedRun;
		/** The hook folder, relative to the checkout; it stays the runner's. */
		hookFolder?: string;
	} & Pick<
		Parameters<typeof runShellCommand>[1],
		"timeoutMs" | "signal" | "onStart" | "openOutputLog"
	>,
): Promise<
	Awaited<ReturnType<typeof runShellCommand>> & { changed: string[] }
> {
	const { checkout, base, isolation, run, signal } = options;
	const until = Date.now() + options.timeoutMs;
	const left = () => Math.max(until - Date.now(), 1_000);
	const name = `tedix-attempt-${crypto.randomUUID()}`;
	const close = () => docker(["rm", "--force", name], 30_000);
	const stopped = () => {
		if (signal?.aborted) throw new Error("The command was stopped");
	};
	const listed = async (...args: string[]) => {
		const ran = await run(["git", "ls-files", "-z", ...args]);
		if (ran.status !== 0)
			throw new Error(`Git could not list the checkout: ${ran.stderr.trim()}`);
		return names(ran.stdout);
	};
	const inSandbox = (args: string[]): Program => [
		isolation.launcher,
		[...isolation.args, TAR, "-C", checkout, ...args],
		{ ...isolation.env, COPYFILE_DISABLE: "1" },
	];
	const inContainer = (args: string[]): Program => [
		"docker",
		["exec", "--interactive", name, ...args],
		dockerEnv(),
	];

	const start = async () => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		let onAbort = () => {};
		const image = await Promise.race([
			commandImage(checkout, base),
			new Promise<never>((_, reject) => {
				onAbort = () => reject(new Error("The command was stopped"));
				signal?.addEventListener("abort", onAbort, { once: true });
				timer = setTimeout(
					() =>
						reject(
							new SandboxUnavailable(
								"The packages for tests and formatting are still being installed, which takes about five minutes after main's packages change. Nothing was run; run the same command again in a few minutes",
							),
						),
					left(),
				);
			}),
		]).finally(() => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		});
		stopped();
		return mustDocker(
			"The container could not start",
			[
				"run",
				"--detach",
				"--rm",
				"--init",
				"--pull=never",
				`--name=${name}`,
				`--label=${CONTAINER_LABEL}=attempt`,
				...CONTAINER_LIMITS,
				`--env=TEDIX_ASSIGNED_CHECKOUT=${CONTAINER_WORK}`,
				`--workdir=${CONTAINER_WORK}`,
				"--entrypoint=sleep",
				image,
				// Ends the container also when this process is gone.
				String(Math.ceil(left() / 1000) + 120),
			],
			60_000,
		);
	};

	signal?.addEventListener("abort", close, { once: true });
	try {
		try {
			await start();
		} catch (error) {
			if (!images.has(base) || !/No such image/i.test(String(error)))
				throw error;
			// Another commit's image replaced this one, or the owner removed it.
			images.delete(base);
			await start();
		}
		const gone = new Set(await listed("--deleted"));
		const sent = new Set(
			(
				await listed(
					"--cached",
					"--others",
					"--exclude-standard",
					"--",
					".",
					LEFT_OUT,
				)
			).filter((path) => !gone.has(path)),
		);
		await pipe(
			inSandbox("--no-mac-metadata --no-xattrs --null -T - -cf -".split(" ")),
			[...sent].join("\0"),
			inContainer([
				"sh",
				"-c",
				`tar -xf - && git init --quiet && touch ${LOADED}`,
			]),
		);
		stopped();
		const ran = await runShellCommand(
			command.replaceAll(checkout, CONTAINER_WORK),
			{
				cwd: checkout,
				env: {},
				timeoutMs: left(),
				signal,
				onStart: options.onStart,
				openOutputLog: options.openOutputLog,
				isolation: {
					launcher: "docker",
					// The shell's start proof goes to a third pipe, which exec has not.
					args: [
						"exec",
						name,
						"with-postgres",
						"/bin/sh",
						"-c",
						'exec 3>/dev/null; exec "$@"',
						"sh",
					],
					env: dockerEnv(),
				},
			},
		);
		if (ran.cancelled || ran.timedOut) return { ...ran, changed: [] };
		const found = await docker(
			[
				"exec",
				name,
				...`find . -name node_modules -prune -o -name .git -prune -o -type f -newercm ${LOADED} -print0`.split(
					" ",
				),
			],
			60_000,
		);
		if (found.status !== 0)
			throw new SandboxUnavailable(
				"The container ended before its changed files could be read",
			);
		const changed = names(Buffer.from(found.output))
			.map((path) => path.replace(/^\.\//, ""))
			.filter(
				(path) =>
					sent.has(path) && !protectedCheckoutPath(path, options.hookFolder),
			);
		if (changed.length)
			await pipe(
				inContainer(["tar", "--null", "-T", "-", "-cf", "-"]),
				changed.map((path) => `./${path}`).join("\0"),
				inSandbox(["-xf", "-"]),
			);
		return { ...ran, changed };
	} catch (error) {
		// Ending the container also breaks whatever step was under way.
		stopped();
		throw error;
	} finally {
		signal?.removeEventListener("abort", close);
		await close();
	}
}
