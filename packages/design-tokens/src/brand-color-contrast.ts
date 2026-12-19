import { type Oklch, oklchToHex, solveContrastLightness } from "./oklch";

const WCAG_AA_NORMAL_TEXT = 4.5;

/** A contrast substitution that was actually made, with the ratio it achieved. */
export interface ContrastSubstitution {
	/** CSS custom property whose value was substituted. */
	token: string;
	mode: "light" | "dark";
	/** Color the tenant asked for (or that was derived for them). */
	requested: string;
	/** Color emitted instead. */
	emitted: string;
	/** Canvas the ratio was measured against. */
	background: string;
	/** Ratio the requested color would have shipped at. */
	requestedRatio: number;
	/** Ratio the emitted color ships at. */
	ratio: number;
	/** False when the canvas itself makes the floor unreachable. */
	meetsTarget: boolean;
}

/** Adjust a semantic text color and record the substitution if it changed. */
export function correctBrandColorContrast(
	seed: Oklch,
	token: string,
	mode: ContrastSubstitution["mode"],
	background: string,
	substitutions: ContrastSubstitution[],
): Oklch {
	const solved = solveContrastLightness(seed, background, WCAG_AA_NORMAL_TEXT);
	if (solved.adjusted) {
		substitutions.push({
			token,
			mode,
			requested: oklchToHex(seed),
			emitted: solved.hex,
			background,
			requestedRatio: solved.seedRatio,
			ratio: solved.ratio,
			meetsTarget: solved.meetsTarget,
		});
	}
	return solved.color;
}
