import {
	getContrastColor,
	getContrastRatio,
	getRelativeLuminance,
} from "./color-contrast";
import { mixHexInOklch } from "./oklch";

export interface OrganizationColorPalette {
	accent: string;
	background: string;
	foreground: string;
	contrast: number;
}

/** Determine both the surface ladder and the palette's CSS color scheme. */
export function paletteIsDark(palette: OrganizationColorPalette): boolean {
	return getRelativeLuminance(palette.background) < 0.18;
}

// The OS surface ladder follows the Console's spacing, scaled by palette
// contrast. Dark surfaces rise toward foreground; light surfaces lift to white.
const DARK_LADDER = {
	elevated: 2,
	recessed: 6,
	surface: 8,
	control: 12,
	tint: 19,
	border: 19,
	input: 31,
	muted: 70,
};
const LIGHT_LADDER = {
	elevated: 1,
	recessed: 3,
	surface: 0,
	control: 0,
	tint: 2,
	border: 7,
	input: 15,
	muted: 55,
};
const LIGHT_SURFACE_LIFT = 90;

// Keep these floors in step with the OS's untenanted high-contrast stylesheet.
const HIGH_CONTRAST_FLOOR = { border: 34, input: 45, muted: 78 };

export function organizationColorVariables(
	palette: OrganizationColorPalette,
	highContrast = false,
): Record<string, string> {
	const { background, foreground, accent } = palette;
	const dark = paletteIsDark(palette);
	const ladder = dark ? DARK_LADDER : LIGHT_LADDER;
	const scale = 1 + (palette.contrast - 50) / 100;
	const step = (anchor: number, floor = 0) =>
		Math.max(
			highContrast ? floor : 0,
			Math.min(100, Math.round(anchor * scale)),
		);
	const mix = (color: string, strength: number) =>
		`color-mix(in oklch, ${color} ${strength}%, ${background})`;
	const surfaces = [background];
	// A valid palette can sit exactly at AA. Keep the ladder from erasing
	// the foreground contrast that the published palette validated.
	const minimum = Math.min(4.6, getContrastRatio(foreground, background));
	const surfaceColor = (color: string, strength: number) => {
		let sample = mixHexInOklch(color, background, strength);
		while (strength > 0 && getContrastRatio(foreground, sample) < minimum) {
			sample = mixHexInOklch(color, background, --strength);
		}
		surfaces.push(sample);
		return mix(color, strength);
	};
	const elevated = surfaceColor(foreground, step(ladder.elevated));
	const recessed = surfaceColor(foreground, step(ladder.recessed));
	const surface = dark
		? surfaceColor(foreground, step(ladder.surface))
		: surfaceColor("#ffffff", step(LIGHT_SURFACE_LIFT));
	const control = dark
		? surfaceColor(foreground, step(ladder.control))
		: surface;
	const tint = surfaceColor(foreground, step(ladder.tint));
	const fill = surfaceColor(foreground, dark ? 19 : 9);
	const fillHover = surfaceColor(foreground, dark ? 31 : 3);
	const readableText = (strength: number) => {
		let color = mixHexInOklch(foreground, background, strength);
		while (
			strength < 100 &&
			surfaces.some((surface) => getContrastRatio(color, surface) < 4.6)
		) {
			color = mixHexInOklch(foreground, background, ++strength);
		}
		return color;
	};
	return {
		"--background": background,
		"--foreground": foreground,
		"--background-lighter": elevated,
		"--background-base": recessed,
		"--card": surface,
		"--card-foreground": foreground,
		"--popover": dark ? tint : background,
		"--popover-foreground": foreground,
		"--primary": accent,
		"--primary-foreground": getContrastColor(accent, "#030303", "#ffffff"),
		"--secondary": control,
		"--secondary-foreground": highContrast ? foreground : readableText(90),
		"--muted": tint,
		"--muted-foreground": readableText(
			step(ladder.muted, HIGH_CONTRAST_FLOOR.muted),
		),
		"--accent": tint,
		"--accent-foreground": foreground,
		"--border": mix(
			foreground,
			step(ladder.border, HIGH_CONTRAST_FLOOR.border),
		),
		"--input": mix(foreground, step(ladder.input, HIGH_CONTRAST_FLOOR.input)),
		"--ring": accent,
		"--tedix-fill": fill,
		"--tedix-fill-hover": fillHover,
	};
}
