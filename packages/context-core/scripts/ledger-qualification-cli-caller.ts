import { execFile } from "node:child_process";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	CLI_TIMEOUT_MS,
	cliFailure,
	parseCliEvaluationEnvelope,
} from "./ledger-qualification-cli-envelope";
import type { EvaluationCaller } from "./ledger-qualification-contract";

export type CliToolExecutor = (args: string[]) => Promise<string>;
const executeCliTool: CliToolExecutor = async (args) => {
	const startedAt = Date.now();
	try {
		const result = await promisify(execFile)("tedix", args, {
			timeout: CLI_TIMEOUT_MS,
			maxBuffer: 16 * 1024 * 1024,
		});
		return result.stdout;
	} catch (error) {
		if (error && typeof error === "object")
			Object.assign(error, { cliElapsedMs: Date.now() - startedAt });
		throw error;
	}
};

export function createCliEvaluationCaller(
	organization: string,
	toolName: string,
	execute: CliToolExecutor = executeCliTool,
	rawResponseDirectory?: string,
): EvaluationCaller {
	if (
		!/^[A-Za-z_$][\w$]*__evaluate_ledger_model$/.test(toolName) ||
		["constructor", "__proto__", "prototype"].includes(toolName.split("__")[0]!)
	)
		throw new Error("Use the exact authorized discovered evaluation tool name");
	return async (input) => {
		if (
			!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
				input.evaluationId,
			)
		)
			throw cliFailure(null);
		const rawResponseFile = rawResponseDirectory
			? join(rawResponseDirectory, `${input.evaluationId}.mcp-response.json`)
			: undefined;
		let capture: Awaited<ReturnType<typeof open>> | undefined;
		try {
			if (rawResponseFile) {
				await mkdir(rawResponseDirectory!, { recursive: true, mode: 0o700 });
				// Reserve before dispatch; never overwrite or replay a captured ID.
				capture = await open(rawResponseFile, "wx", 0o600);
			}
		} catch (error) {
			throw cliFailure(error);
		}
		let raw = "";
		let executionError: unknown;
		try {
			raw = await execute([
				"-w",
				"connect",
				"--organization",
				organization,
				"mcp",
				"call",
				"tools/call",
				"--params",
				JSON.stringify({ name: toolName, arguments: input }),
				"--json",
			]);
		} catch (error) {
			executionError = error;
			if (
				error &&
				typeof error === "object" &&
				typeof (error as { stdout?: unknown }).stdout === "string"
			)
				raw = (error as { stdout: string }).stdout;
		}
		try {
			if (capture) {
				// Full exact CLI stdout is durable before any protocol/schema parsing.
				await capture.writeFile(raw);
				await capture.sync();
			}
		} catch (error) {
			throw cliFailure(error);
		} finally {
			await capture?.close().catch((error) => {
				throw cliFailure(error);
			});
		}
		if (executionError) {
			throw cliFailure(
				typeof executionError === "object"
					? { ...executionError, rawResponseFile }
					: executionError,
			);
		}
		return parseCliEvaluationEnvelope(raw, rawResponseFile);
	};
}
