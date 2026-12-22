import {
	COMPUTER_EXECUTION_STREAM_CHARS,
	computerExecutionModelOutput,
} from "./computer-execution-model-output";
import {
	CODE_SEARCH_TOOL_DESCRIPTION,
	codeSearchInputSchema,
} from "./computer-code-search";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { createPatch } from "diff";
import type { DurableCodeWorkspace } from "./durable-codemode-contracts";
import { recordToolRead, refuseStaleWrite } from "./read-evidence";
import type { ComputerEnvironmentController } from "./computer-environment";
import type { ComputerEnvironment } from "./computer-environment-types";
import { record } from "./computer-environment-receipts";

const fileOperations = new Set([
	"read",
	"write",
	"edit",
	"delete",
	"ls",
	"find",
	"grep",
]);

const scratchOnly = new Set([
	"repo_load",
	"clone_repo",
	"run_git",
	"workspace_snapshot",
]);

const execInputSchema = z.strictObject({
	command: z.string().min(1).max(32_000),
	env: z
		.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(8192))
		.refine(
			(env) => Object.keys(env).length <= 64,
			"At most 64 environment entries",
		)
		.optional(),
	cwd: z.string().max(4096).optional(),
	killAfterMs: z
		.number()
		.int()
		.min(1000)
		.max(21_600_000)
		.optional()
		.describe(
			"Optional hard execution deadline that kills the command on the computer (exit 124, timedOut: true). This is the ONLY way a command gets killed by time; omit it for ordinary work. It is not how long to wait for a response: long commands detach and return executionId automatically.",
		),
});

export function createComputerEnvironmentTools(
	nativeTools: ToolSet,
	computer: ComputerEnvironmentController,
): ToolSet {
	const tools: ToolSet = {};
	for (const [name, definition] of Object.entries(nativeTools)) {
		if (definition.type === "provider" || !definition.execute) {
			tools[name] = definition;
			continue;
		}
		const execute = definition.execute;
		tools[name] = {
			...definition,
			...(definition.toModelOutput
				? {
						toModelOutput: (
							input: Parameters<
								NonNullable<typeof definition.toModelOutput>
							>[0],
						) =>
							record(input.output).operation
								? { type: "text" as const, value: JSON.stringify(input.output) }
								: definition.toModelOutput!(input),
					}
				: {}),
			execute: async (input, options) => {
				const environment = await computer.selected();
				const scope = computer.scopeKey;
				// Read evidence is recorded and enforced on BOTH filesystems from the
				// one chokepoint: a compaction that summarized a read away must not
				// license a write, whichever surface holds the file.
				const cwd = environment?.cwd;
				const refusal = refuseStaleWrite(scope, name, cwd, input);
				if (refusal) return refusal;
				const note = (output: unknown) => {
					recordToolRead(scope, name, cwd, input, output);
					return output;
				};
				if (!environment) return note(await execute(input, options));
				if (fileOperations.has(name))
					return note(await computer.file(name, record(input)));
				if (scratchOnly.has(name))
					return {
						ok: false,
						error:
							"Your files are in the Linux computer. Use read/edit and exec with Git there; this operation addresses the separate scratch workspace.",
					};
				return note(await execute(input, options));
			},
		};
	}
	return {
		...tools,
		open_computer: tool({
			description:
				"Open or reuse this task's full Linux computer. File tools and exec then operate on that computer for all subsequent turns. Choose repository only to prepare the configured checkout; shell starts without cloning or installing anything. Scratch files are separate and are not copied. Open before writing coding files. Acquisition and readiness checks are automatic; a continuation cannot adopt or replace another Work Attempt's lease. Resolve a returned ownership or preparation dependency before retrying. If readiness is unknown, observe this same acquisition without creating another Home run. After a confirmed open, run relative exec commands with cwd omitted so the next call checks readiness and selects the checkout. Use returned repository cwd only when ready:true.",
			inputSchema: z.object({
				repository: z.boolean().optional(),
			}),
			execute: ({ repository }, options) =>
				computer.open(
					repository === undefined
						? undefined
						: repository
							? "repository"
							: "shell",
					options.toolCallId,
				),
		}),
		exec: tool({
			toModelOutput: computerExecutionModelOutput,
			description: `Execute a shell command in the selected computer. Before open_computer, this is a lightweight text shell without native processes or network. After open_computer, this is full Linux with Node, Bun, Python and Git. Short commands return terminal results. Returned stdout/stderr over ${COMPUTER_EXECUTION_STREAM_CHARS} characters show only the first and last ${COMPUTER_EXECUTION_STREAM_CHARS / 2}; use native read with continuations for complete source and instruction files. A command that outlives the wait is DETACHED, never killed: you get { status: "running", executionId } and the process keeps running. You will be woken exactly once with its exit code and output tail when it finishes, so do not predict how long a command takes and do not poll for completion — carry on with other work, or end the turn. Typecheck, test, install and build commands are expected to take this path. Use cancel_execution to stop a detached command. Never repeat a command with an unknown or running outcome.`,
			inputSchema: execInputSchema,
			execute: async (input, options) => {
				// Facet proxies invoke execute directly, including retained descriptors.
				// Validate before inspecting or dispatching either filesystem.
				const { killAfterMs, ...command } = execInputSchema.parse(input);
				const normalized = {
					...command,
					...(killAfterMs === undefined ? {} : { timeoutMs: killAfterMs }),
				};
				if (
					(await computer.hasEffect(options.toolCallId)) ||
					(await computer.selected())
				)
					return computer.exec(normalized, options.toolCallId);
				return nativeTools.exec?.execute?.(normalized, options);
			},
		}),
		code_search: tool({
			toModelOutput: computerExecutionModelOutput,
			description: CODE_SEARCH_TOOL_DESCRIPTION,
			inputSchema: codeSearchInputSchema,
			execute: (input) => computer.codeSearch(input),
		}),
		start_computer_preview: tool({
			description:
				"Start a web server on a selected Linux Computer port and return a browser link for signed-in organization owners and admins. Previews show HTML and relative assets; scripts and forms are disabled. Serve only the preview directory. Open Computer first, then share browserUrl and leave Computer open while the person reviews it.",
			inputSchema: z.object({
				command: z.string().trim().min(1).max(4000),
				port: z.number().int().min(1024).max(65535),
			}),
			execute: ({ command, port }, { toolCallId }) =>
				computer.devServer(command, port, toolCallId),
		}),
		close_computer: tool({
			description:
				"Close this task computer when finished. Stops its processes and releases the environment; publish source changes and artifacts first. Completed execution results remain readable.",
			inputSchema: z.object({}),
			execute: () => computer.close(),
		}),
		read_execution: tool({
			toModelOutput: computerExecutionModelOutput,
			description:
				'Read a command from this computer on demand — to look at a detached command\'s progress early, or to re-read one you already collected. You do NOT need this to learn that a detached command finished: that arrives on its own as a completion notification. A finished command returns immediately with exitCode and the tail of stdout/stderr (full logs stay in artifactRefs). A still-running command waits briefly for an update and returns { status: "running", executionId }; it is still running and its notification is still owed, so never call this in a loop and never re-run the command.',
			inputSchema: z.object({ executionId: z.string().min(1) }),
			execute: ({ executionId }) => computer.execution(executionId, false),
		}),
		cancel_execution: tool({
			toModelOutput: computerExecutionModelOutput,
			description: "Cancel a running command in this computer.",
			inputSchema: z.object({ executionId: z.string().min(1) }),
			execute: ({ executionId }) => computer.execution(executionId, true),
		}),
	};
}

/** Code Mode uses the selected computer too; bounded raw reads never publish partial files. */
export function computerEnvironmentWorkspace(
	scratch: DurableCodeWorkspace,
	computer: ComputerEnvironmentController,
	bound?: ComputerEnvironment | null,
): DurableCodeWorkspace {
	const checked = async (operation: string, input: Record<string, unknown>) => {
		const result = record(
			bound
				? await computer.fileIn(bound, operation, input)
				: await computer.file(operation, input),
		);
		if (result.ok !== true || result.truncated)
			throw new Error(
				String(result.error ?? "Computer file operation did not complete"),
			);
		return result;
	};
	const readFile = async (path: string): Promise<string | null> => {
		if (!(bound === undefined ? await computer.selected() : bound))
			return scratch.readFile(path);
		const result = await checked("read_file", { path });
		if (result.content === null) return null;
		if (typeof result.content !== "string")
			throw new Error("Computer did not return complete file content");
		return result.content;
	};
	return {
		readFile,
		writeReversibleFile: async (path, content) => {
			if (!(bound === undefined ? await computer.selected() : bound)) {
				if (!scratch.writeReversibleFile)
					throw new Error(
						"Workspace does not support owner-guarded reversible writes",
					);
				return scratch.writeReversibleFile(path, content);
			}
			const result = await checked("reversible_write", { path, content });
			if (
				result.previousContent !== null &&
				typeof result.previousContent !== "string"
			)
				throw new Error(
					"Computer returned an invalid reversible write receipt",
				);
			return { previousContent: result.previousContent as string | null };
		},
		restoreFile: async (path, expectedContent, previousContent) => {
			if (!(bound === undefined ? await computer.selected() : bound)) {
				if (!scratch.restoreFile)
					throw new Error("Workspace does not support owner-guarded rollback");
				return scratch.restoreFile(path, expectedContent, previousContent);
			}
			await checked("guarded_restore", {
				path,
				expectedContent,
				previousContent,
			});
		},
		writeFile: async (path, content) => {
			if (!(bound === undefined ? await computer.selected() : bound))
				return scratch.writeFile(path, content);
			await checked("write", { path, content });
		},
		deleteFile: async (path) => {
			if (!(bound === undefined ? await computer.selected() : bound))
				return scratch.deleteFile(path);
			await checked("delete", { path });
			return true;
		},
		diffContent: async (path, content) =>
			createPatch(path, (await readFile(path)) ?? "", content),
	};
}
