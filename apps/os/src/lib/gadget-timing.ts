const categories = [
	"document",
	"sheet",
	"slides",
	"builtin",
	"widget",
	"app",
	"unknown",
] as const;
const failures = [
	"none",
	"load",
	"empty",
	"timeout",
	"unavailable",
	"closed",
] as const;
export type GadgetCategory = (typeof categories)[number];
export type GadgetFailure = (typeof failures)[number];

export function gadgetTimingLine(value: unknown) {
	if (!value || typeof value !== "object" || !("gadgetOpen" in value))
		return null;
	const v = value.gadgetOpen;
	if (
		!v ||
		typeof v !== "object" ||
		!("category" in v) ||
		!("failure" in v) ||
		!("usableMs" in v)
	)
		return null;
	const { category, failure, usableMs } = v;
	if (
		!categories.some((c) => c === category) ||
		!failures.some((f) => f === failure)
	)
		return null;
	if (
		failure === "none"
			? typeof usableMs !== "number" ||
				!Number.isInteger(usableMs) ||
				usableMs < 0 ||
				usableMs > 600000
			: usableMs !== null
	)
		return null;
	return { category, usableMs, failure };
}
