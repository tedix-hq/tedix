import type { createInterface } from "node:readline/promises";
import type { CommandContext } from "./command-types";
import { approvalScopeKey, composeMultiline } from "./composer";
import { dim } from "./format-colors";
import { printUnknownPayload } from "./format-payloads";
import type { HomeRunSummary } from "./home-payload";
import type { ColorMode } from "./terminal";
import { faint, muted, warn } from "./theme";

/** Build the prompt string, including the in-flight count when nonzero. */
export function formatInteractivePrompt(inFlightCount: number): string {
	return inFlightCount > 0 ? `tedix [${inFlightCount} running]> ` : "tedix> ";
}

// ─── CLEAR_LINE mirror so printAbovePrompt can erase the prompt line ─────────
const CLEAR_LINE = "\r[K";

/**
 * Print a settled result ABOVE the live readline prompt without corrupting it —
 * the non-TTY / --json readline fallback (the ink REPL commits to its transcript
 * instead). CLEAR_LINE erases the prompt line, we write the content, then
 * repaint the prompt + partial input so the operator sees what they were typing.
 */
export function printAbovePrompt(
	label: string,
	lines: string[],
	rl: ReturnType<typeof createInterface>,
): void {
	const stream = process.stdout;
	stream.write(CLEAR_LINE);
	stream.write(`↳ [${label}]\n`);
	for (const line of lines) {
		stream.write(`${line}\n`);
	}
	const partial = (rl.line ?? "").slice(0, rl.cursor ?? 0);
	stream.write(`tedix> ${partial}`);
}

/**
 * When an interactive turn parks on requires_approval, drive the decision inline
 * instead of telling the operator to leave for Tedix OS. Supports a session-scoped
 * "always approve" cache (a common pattern): `[a]lways` approves this card AND
 * auto-approves future cards with the same scope key (e.g. the same write
 * capability or delegation target) for the rest of the REPL session. The cache
 * is in-memory only — never persisted, never cross-session.
 */
export async function promptApproval(
	summary: HomeRunSummary,
	ctx: CommandContext,
	rl: ReturnType<typeof createInterface>,
	alwaysApprove: Set<string>,
): Promise<void> {
	const scope = approvalScopeKey(summary);
	const respond = async (decision: "approve" | "reject", always: boolean) => {
		printUnknownPayload(
			await ctx.client.respondHomeApproval({
				decision,
				homeRunId: summary.homeRunId,
				note: `${decision}${always ? ` (always:${scope})` : ""} from tedix-cli`,
			}),
			ctx.json,
		);
	};

	if (alwaysApprove.has(scope)) {
		console.log(dim(`  ↳ auto-approved (always: ${scope})`, ctx.color));
		await respond("approve", true);
		return;
	}

	let answer: string;
	try {
		answer = (
			await rl.question(
				`Approve this run? [y]es / [n]o / [a]lways (${scope}) / Enter to skip: `,
			)
		)
			.trim()
			.toLowerCase();
	} catch {
		return;
	}
	const always = answer === "a" || answer === "always";
	const decision =
		answer === "y" || answer === "yes" || always
			? "approve"
			: answer === "n" || answer === "no"
				? "reject"
				: undefined;
	if (!decision) return; // skip — leave it parked for later /approve
	if (always) {
		alwaysApprove.add(scope);
		console.log(
			dim(`  ↳ will auto-approve "${scope}" for this session`, ctx.color),
		);
	}
	await respond(decision, always);
}

/**
 * Read one logical input line with `\`-continuation multiline. Gated to an
 * interactive TTY: over a non-TTY pipe, node:readline
 * won't deliver the continuation line to a second `question`, so we keep the
 * line literal there (composeMultiline is null-safe so a dropped continuation
 * never throws + drops the turn).
 */
export async function readComposedLine(
	rl: ReturnType<typeof createInterface>,
	prompt: string,
): Promise<string> {
	return composeMultiline(
		(p) => rl.question(p),
		prompt,
		Boolean(process.stdin.isTTY),
	);
}

/**
 * Non-interactive surfacing of a parked approval (the inline [y]/[n]/[a] prompt
 * needs a TTY). Print the exact resolve commands so a scripted/piped operator
 * isn't left with a silently-skipped safety gate.
 *
 * Fix #8: in --json mode the message goes to stderr so it doesn't corrupt the
 * JSON stdout stream.
 */
export function printApprovalCommands(
	summary: HomeRunSummary,
	color: ColorMode,
	json = false,
): void {
	const id = summary.homeRunId;
	const detail = summary.assistantText?.trim() ?? "";
	if (json) {
		console.error(
			`Run ${id} is parked for approval — resolve with: tedix approve ${id} / tedix reject ${id}`,
		);
		return;
	}
	const lines = [
		`${warn("●", color)} ${warn("Approval required", color)}  ${faint(`run ${id}`, color)}`,
		...(detail ? [`  ${muted(detail.slice(0, 240), color)}`] : []),
		`  ${faint("approve", color)} tedix approve ${id}    ${faint("reject", color)} tedix reject ${id}    ${faint("steer", color)} tedix steer ${id} "…"`,
	];
	console.log(lines.join("\n"));
}
