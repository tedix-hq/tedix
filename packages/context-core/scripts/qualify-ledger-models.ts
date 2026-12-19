import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	LedgerEvaluationSurface,
	LedgerEvaluationPromptVariant,
} from "../src/ledger-model-evaluation-types";
import { createCliEvaluationCaller } from "./ledger-qualification-cli-caller";
import { MODELS, type ModelRef } from "./ledger-qualification-contract";
import type { ReviewedLedgerContinuation } from "./ledger-qualification-receipts";
import { runLedgerQualification } from "./ledger-qualification-runner";

async function main(args: string[]) {
	const option = (name: string) => {
		const index = args.indexOf(name);
		return index < 0 ? undefined : args[index + 1];
	};
	if (
		(option("-w") ?? option("--workspace")) !== "connect" ||
		(args.includes("--workspace") && option("--workspace") !== "connect") ||
		(args.includes("-w") && option("-w") !== "connect")
	)
		throw new Error(
			"Pass -w connect explicitly; qualification uses the existing authenticated Connect profile",
		);
	const directory = option("--out");
	const organization = option("--organization");
	if (!directory || !organization)
		throw new Error(
			"Pass --out <local-artifact-directory> and --organization <authorized-organization>",
		);
	const maximum = Number(option("--max-calls") ?? 12);
	if (!Number.isInteger(maximum) || maximum < 1 || maximum > 1000)
		throw new Error("--max-calls must be 1..1000 (default12)");
	const model = option("--model") as ModelRef | undefined;
	if (model && !MODELS.includes(model))
		throw new Error("Unknown fixed evaluation model");
	try {
		if ((await readdir(directory)).length && !args.includes("--resume"))
			throw new Error(
				"Artifact directory already exists; use --resume to retain previous receipts",
			);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const callable = option("--callable");
	if (!callable || !/^[A-Za-z_$][\w$]*\.evaluate_ledger_model$/.test(callable))
		throw new Error(
			"Pass --callable <namespace.evaluate_ledger_model> from current authorized tool discovery",
		);
	const toolName = option("--tool-name");
	if (!toolName)
		throw new Error(
			"Pass --tool-name <live-discovered-wire-name> from current authorized native tool discovery",
		);
	const call = createCliEvaluationCaller(
		organization,
		toolName,
		undefined,
		directory,
	);
	const continuationPath = option("--continuation-manifest");
	const continuation = continuationPath
		? (JSON.parse(
				await readFile(continuationPath, "utf8"),
			) as ReviewedLedgerContinuation)
		: undefined;
	if (
		(args.includes("--surface") && !option("--surface")) ||
		(args.includes("--prompt-variant") && !option("--prompt-variant"))
	)
		throw new Error("Pass a value for each fixed evaluation selector");
	const summary = await runLedgerQualification(
		directory,
		call,
		model ? [model] : MODELS,
		maximum,
		{
			continuation,
			organization,
			callable,
			toolName,
			surface: option("--surface") as LedgerEvaluationSurface | undefined,
			promptVariant: option("--prompt-variant") as
				| LedgerEvaluationPromptVariant
				| undefined,
		},
	);
	await writeFile(
		join(directory, "summary.json"),
		JSON.stringify(summary, null, 2),
		{ mode: 0o600 },
	);
	console.log(
		JSON.stringify(
			{ dispatched: summary.dispatched, groups: summary.groups },
			null,
			2,
		),
	);
}
if (import.meta.main) await main(process.argv.slice(2));
