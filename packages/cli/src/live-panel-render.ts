import { formatDuration } from "./format-colors";
import {
	humanizeActivity,
	isActivityNoise,
	truncateCp,
} from "./live-panel-activity";
import type { ChildPanelRow, RunState } from "./live-panel-types";
import type { ColorMode } from "./terminal";
import { accent, faint } from "./theme";

export const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const LABEL_MAX = 24;

/** Format token count as human-readable, e.g. 1200 → "1.2k". */
function fmtTokens(n: number): string {
	if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
	return String(n);
}

export function renderChildPanelRow(
	child: ChildPanelRow,
	frameIndex: number,
): string {
	const marker =
		child.status === "completed"
			? "✓"
			: child.status === "failed"
				? "!"
				: child.status === "canceled"
					? "–"
					: child.status === "requires_approval"
						? "◇"
						: FRAMES[frameIndex % FRAMES.length];
	const objective = child.objective
		? `  ${truncateCp(child.objective, 42)}`
		: "";
	return `      ${marker} ${truncateCp(child.label, 18).padEnd(18, " ")}${objective}`;
}

/**
 * Render a terminal row with the run label, activity, and right-aligned cost.
 * When color is enabled, alignment still uses the uncolored text widths.
 */
export function renderPanelRow(
	state: RunState,
	frameIndex: number,
	now: number,
	columns = 80,
	color?: ColorMode,
): string {
	const frame = FRAMES[frameIndex % FRAMES.length];
	const label = truncateCp(state.entry.label, LABEL_MAX);
	const elapsedMs = now - state.entry.startedAt;
	const elapsed = formatDuration(elapsedMs);

	const bodyParts: string[] = [];
	const summary = state.summary;

	const target = summary?.targetTediLabel;
	if (target) bodyParts.push(`→ ${target}`);

	const rawActivity =
		summary?.progressDetail ?? summary?.progressLabel ?? summary?.status ?? "";
	const activity = rawActivity ? humanizeActivity(rawActivity) : "";
	if (activity && !isActivityNoise(activity)) {
		bodyParts.push(activity);
	}

	// A completed branch count does not imply the parent has finished its answer.
	if (
		state.childTotal !== undefined &&
		state.childTotal > 0 &&
		state.childDone !== undefined
	) {
		const failed = state.childFailed ?? 0;
		const isInternalFanout =
			state.children?.some((child) => /^Fan-out\b/i.test(child.label)) ?? false;
		const progress = isInternalFanout
			? `fan-out ${state.childDone}/${state.childTotal}`
			: `${state.childDone}/${state.childTotal} done`;
		const fanout = failed > 0 ? `${progress} · ${failed} failed` : progress;
		bodyParts.push(fanout);
	}

	const body = bodyParts.join(" · ");

	const costParts: string[] = [elapsed];
	if (state.tokens !== undefined && state.tokens > 0) {
		costParts.push(`↓${fmtTokens(state.tokens)}`);
	}
	const cost = costParts.join(" · ");

	const prefix = `  ${frame} ${label.padEnd(LABEL_MAX, " ")}  `;
	const minRow = `${prefix}${body} ${cost}`;
	const rowLen = [...minRow].length;

	if (rowLen >= columns) {
		// Terminal too narrow: fall back to no padding.
		return color?.enabled
			? `  ${accent(frame ?? "", color)} ${label.padEnd(LABEL_MAX, " ")}  ${body} ${faint(cost, color)}`
			: minRow;
	}

	const prefixLen = [...prefix].length;
	const costLen = [...cost].length;
	const bodyLen = [...body].length;
	const gapLen = Math.max(1, columns - prefixLen - bodyLen - costLen);
	const padded = body + " ".repeat(gapLen);
	if (color?.enabled) {
		const coloredPrefix = `  ${accent(frame ?? "", color)} ${label.padEnd(LABEL_MAX, " ")}  `;
		return `${coloredPrefix}${padded}${faint(cost, color)}`;
	}
	return `${prefix}${padded}${cost}`;
}

/** Render the full multi-line panel header and rows. */
export function renderPanel(
	states: RunState[],
	frameIndex: number,
	now: number,
): string[] {
	if (states.length === 0) return [];
	const lines: string[] = [`tedix [${states.length} running]`];
	for (const state of states) {
		lines.push(renderPanelRow(state, frameIndex, now));
	}
	return lines;
}
