import type { ColorMode } from "./terminal";

export function resolveColorMode(opts?: {
	isTty?: boolean;
	json?: boolean;
	noColor?: boolean;
}): ColorMode {
	if (opts?.json) return { enabled: false };
	if (opts?.noColor) return { enabled: false };
	if (process.env.NO_COLOR !== undefined) return { enabled: false };
	if (process.env.TERM === "dumb") return { enabled: false };
	const isTty =
		opts?.isTty !== undefined ? opts.isTty : process.stdout.isTTY === true;
	return { enabled: isTty };
}

function ansi(code: string, text: string, mode: ColorMode): string {
	if (!mode.enabled) return text;
	return `\x1b[${code}m${text}\x1b[0m`;
}

export function green(text: string, mode: ColorMode): string {
	return ansi("32", text, mode);
}

export function red(text: string, mode: ColorMode): string {
	return ansi("31", text, mode);
}

export function yellow(text: string, mode: ColorMode): string {
	return ansi("33", text, mode);
}

export function cyan(text: string, mode: ColorMode): string {
	return ansi("36", text, mode);
}

export function dim(text: string, mode: ColorMode): string {
	return ansi("2", text, mode);
}

/**
 * Three-tier human duration: sub-second as `Xms`, under a minute as `X.Xs`,
 * longer as `Xm Y.Ys`. Used for the live elapsed clock on the spinner and
 * run-end timing.
 */
export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "0ms";
	const roundedMs = Math.round(ms);
	if (roundedMs < 1000) return `${roundedMs}ms`;
	const tenths = Math.round(ms / 100);
	if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
	const minutes = Math.floor(tenths / 600);
	const seconds = (tenths % 600) / 10;
	return `${minutes}m ${seconds.toFixed(1)}s`;
}

export function statusColor(
	status: string | undefined,
	mode: ColorMode,
): string {
	if (!status) return dim("(none)", mode);
	if (status === "completed") return green(status, mode);
	if (status === "failed" || status === "canceled") {
		return red(status, mode);
	}
	if (status === "requires_approval") return yellow(status, mode);
	if (status === "running" || status === "active" || status === "queued") {
		return cyan(status, mode);
	}
	return dim(status, mode);
}
