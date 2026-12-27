import { posix } from "node:path";
import { shellQuote } from "./computer-code-search";
import type { DurableCodeWorkspace } from "./durable-codemode-contracts";
import type { ComputerEnvironmentController } from "./computer-environment";
import type {
	ComputerEnvironment,
	ComputerEnvironmentStore,
} from "./computer-environment-types";
import {
	record,
	computerEffectKey,
	executionOutcome,
	type ComputerEffect,
} from "./computer-environment-receipts";
import { computerEnvironmentWorkspace } from "./computer-environment-tools";

export function computerRepositoryReader(
	scratch: DurableCodeWorkspace,
	computer: ComputerEnvironmentController,
): (path: string) => Promise<string | null> {
	return async (path) => {
		const environment = await computer.selected();
		if (!environment) return scratch.readFile(path);
		if (environment.preparation !== "repository")
			throw new Error(
				"This computer has no configured repository checkout. Open repository mode before coding a repository.",
			);
		const relative = path.startsWith("repo/") ? path.slice(5) : path;
		if (posix.isAbsolute(relative) || relative.split("/").includes(".."))
			throw new Error(
				"Repository reads require a relative path without parent-directory segments.",
			);
		return computerEnvironmentWorkspace(scratch, computer).readFile(
			`${environment.cwd}/${posix.normalize(relative)}`,
		);
	};
}

/** Read repository identity from the same selected checkout as repository files. */
export function computerRepositoryGitReader(
	scratch: (argv: string[]) => Promise<{ stdout: string; exitCode: number }>,
	computer: Pick<ComputerEnvironmentController, "selected" | "exec">,
): (argv: string[]) => Promise<{ stdout: string; exitCode: number }> {
	return async (argv) => {
		const allowed =
			(argv.length === 3 &&
				argv[0] === "config" &&
				argv[1] === "--get" &&
				argv[2] === "remote.origin.url") ||
			(argv.length === 2 &&
				argv[0] === "rev-parse" &&
				/^[a-zA-Z0-9_./-]+$/.test(argv[1]!) &&
				!argv[1]!.startsWith("-"));
		if (!allowed) throw new Error("Unsupported repository identity read");
		const environment = await computer.selected();
		if (!environment) return scratch(argv);
		if (environment.preparation !== "repository")
			throw new Error("Computer has no repository checkout");
		const result = record(
			await computer.exec({
				command: ["git", ...argv].map(shellQuote).join(" "),
				cwd: environment.cwd,
			}),
		);
		if (
			result.terminal !== true ||
			typeof result.exitCode !== "number" ||
			typeof result.stdout !== "string"
		)
			throw new Error(
				"Repository identity read is unavailable; refresh before proposing",
			);
		return { stdout: result.stdout, exitCode: result.exitCode };
	};
}

/** The one-shot state API is explicitly scratch-only. Never let it write behind Linux tools. */
export function computerScratchState<T extends object>(
	scratch: T,
	computer: ComputerEnvironmentController,
): T {
	return new Proxy(scratch, {
		get(target, key, receiver) {
			const value = Reflect.get(target, key, receiver);
			if (typeof value !== "function") return value;
			return async (...args: unknown[]) => {
				if (await computer.selected())
					throw new Error(
						"state.* addresses scratch storage. Use Computer file tools or durable Code Mode for the open Linux computer.",
					);
				return Reflect.apply(value, target, args);
			};
		},
	});
}

export async function reconcileComputerEffect(
	store: Pick<ComputerEnvironmentStore, "get">,
	toolCallId: string,
	read: (
		environment: ComputerEnvironment,
		executionId: string,
	) => Promise<unknown>,
) {
	const effect = await store.get<ComputerEffect>(computerEffectKey(toolCallId));
	if (!effect) return null;
	if (effect.outcome)
		return {
			executionId: effect.executionId,
			terminal: true,
			...effect.outcome,
		};
	const result = record(await read(effect.environment, effect.executionId));
	const running =
		result.ok === true &&
		result.found === true &&
		result.running === true &&
		result.terminal === false;
	if (result.terminal !== true && !running) return null;
	return {
		executionId: effect.executionId,
		terminal: result.terminal === true,
		...(running ? { running: true as const } : {}),
		...executionOutcome(result),
	};
}
