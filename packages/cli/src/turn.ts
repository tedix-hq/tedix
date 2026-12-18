import { StatusSpinner, spinnerLabel } from "./activity";
import { summaryAnswerText } from "./format";
import { resolveColorMode } from "./format-colors";
import type { TedixHomeClient } from "./home-client";
import { type HomeRunSummary, isSettledHomeStatus } from "./home-payload";
import { askHomeOnce } from "./home-submission";
import { appendLocalRepoContext } from "./local-context";
import { renderMarkdown } from "./markdown";
import { isAuthError } from "./operator/runtime-errors";
import type { CliOptions } from "./shared";
import type { ColorMode } from "./terminal";
import { hydrateDelegatedChildResult } from "./turn-child-result";
import { waitForSettlement } from "./turn-settlement";

function kernelTurnMetadata(
	options: CliOptions,
	mode: "interactive" | "one-shot",
): Record<string, unknown> {
	return {
		source: "tedix-cli",
		cwd: process.cwd(),
		mode,
		...(options.delegationWorkItemId
			? { workItemId: options.delegationWorkItemId }
			: {}),
		...(options.requireCodeProof ? { requiredProofKind: "code" } : {}),
		...(options.requireWorkstation
			? {
					effortClass: "embodied",
					needsEmbodiedSurface: true,
					requireWorkstation: true,
				}
			: {}),
	};
}

function makeSpinner(options: CliOptions): StatusSpinner {
	// Fix #7: pass noColor so the spinner respects --no-color (not just --json).
	const color = resolveColorMode({
		json: options.json,
		noColor: options.noColor,
	});
	// Promotion commits answer lines into the SAME stream the settled summary
	// prints to, so it may only engage when that stream is the terminal. Piping
	// stdout (`tedix ask … | tee`) keeps the pre-promotion lane: the whole
	// canonical answer lands on stdout exactly as before.
	const promotes =
		process.stderr.isTTY === true &&
		process.stdout.isTTY === true &&
		!options.json;
	return new StatusSpinner({
		animate: process.stderr.isTTY === true,
		quiet: options.json,
		color,
		...(promotes
			? {
					commit: (line: string) => {
						process.stdout.write(`${line}\n`);
					},
					renderAnswer: (text: string, width: number) =>
						renderMarkdown(text, color, width).split("\n"),
				}
			: {}),
	});
}

export async function sendOne(
	client: TedixHomeClient,
	options: CliOptions,
	color: ColorMode,
	content: string,
): Promise<HomeRunSummary> {
	const contentWithContext = options.repoContext
		? appendLocalRepoContext(content)
		: content;
	// Start the spinner before ask so submission is visible during the initial
	// round-trip too — fast answer_in_home turns settle in that call.
	const spinner = makeSpinner(options);
	spinner.start("Submitting to Home…");
	try {
		let summary: HomeRunSummary;
		try {
			({ summary } = await askHomeOnce({
				client,
				content: contentWithContext,
				conversationId: options.conversationId,
				delegateToTediId: options.delegateToTediId,
				verifyCommand: options.verifyCommand,
				metadata: kernelTurnMetadata(
					options,
					options.prompt ? "one-shot" : "interactive",
				),
				timeoutMs: options.pollTimeoutMs,
				onRecover: () => spinner.update("Reconnecting to the run…"),
			}));
		} catch (error) {
			if (isAuthError(error)) {
				throw new Error(
					"Authentication failed — your token is invalid or expired. Run `tedix login`, or check TEDIX_MCP_BEARER_TOKEN / TEDIX_MCP_API_KEY.",
				);
			}
			throw error;
		}
		spinner.update(spinnerLabel(summary, color));
		const settled =
			!options.poll || isSettledHomeStatus(summary.status)
				? await hydrateDelegatedChildResult(client, summary, options)
				: await waitForSettlement(
						client,
						summary.homeRunId,
						summary,
						options,
						color,
						spinner,
					);
		// Commit whatever the live region still holds, reconciled against the
		// canonical answer, and record how much of it is already in scrollback so
		// the summary does not reprint text the user has read.
		const rendered = spinner.settleStream(summaryAnswerText(settled));
		return rendered ? { ...settled, renderedAnswerPrefix: rendered } : settled;
	} finally {
		spinner.stop();
	}
}
