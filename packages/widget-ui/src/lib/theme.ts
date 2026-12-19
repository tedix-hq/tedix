import type { ContrastSubstitution as BrandContrastSubstitution } from "@tedix/design-tokens/brand-color-contrast";
import {
	type BrandColorProfile,
	buildBrandColorVariables,
} from "@tedix/design-tokens/brand-colors";

export type BrandColor = NonNullable<BrandColorProfile["colors"]>[number];
export type ContrastSubstitution = BrandContrastSubstitution;

export interface BrandTypography {
	fontFamily?: string;
	fonts?: string[];
	headingFont?: string;
	bodyFont?: string;
}

export interface BrandingProfile extends BrandColorProfile {
	logo?: string;
	favicon?: string;
	ogImage?: string;
	typography?: BrandTypography;
	colorScheme?: "light" | "dark";
	name?: string;
	tagline?: string;
	socialLinks?: Record<string, string>;
}

export interface BrandThemeResult {
	css: string;
	substitutions: ContrastSubstitution[];
}

export function buildBrandTheme(branding: BrandingProfile): BrandThemeResult {
	const { baseVars, lightVars, darkVars, substitutions } =
		buildBrandColorVariables(branding);
	const typography = branding.typography;
	if (typography?.fontFamily) {
		baseVars.push(`--brand-font-family: ${typography.fontFamily};`);
		baseVars.push(`--font-sans: ${typography.fontFamily};`);
	}
	if (typography?.headingFont) {
		baseVars.push(`--brand-heading-font: ${typography.headingFont};`);
	}
	if (typography?.bodyFont) {
		baseVars.push(`--brand-body-font: ${typography.bodyFont};`);
	}

	// :root:root outranks widget defaults. The selectors also work in
	// third-party hosts that switch classes without setting color-scheme.
	const blocks: string[] = [];
	if (baseVars.length > 0) {
		blocks.push(`:root:root {\n  ${baseVars.join("\n  ")}\n}`);
	}
	if (lightVars.length > 0) {
		blocks.push(
			`:root:root:not(.dark), :root:root[data-theme="light"] {\n  ${lightVars.join("\n  ")}\n}`,
		);
	}
	if (darkVars.length > 0) {
		blocks.push(
			`:root:root.dark, :root:root[data-theme="dark"] {\n  ${darkVars.join("\n  ")}\n}`,
		);
	}
	return { css: blocks.join("\n"), substitutions };
}

export function generateBrandThemeCss(branding: BrandingProfile): string {
	return buildBrandTheme(branding).css;
}

export function getBrandThemeContrastReport(
	branding: BrandingProfile,
): ContrastSubstitution[] {
	return buildBrandTheme(branding).substitutions;
}

export function getPrimaryColor(
	branding?: BrandingProfile | null,
): string | null {
	if (branding?.primaryColor) return branding.primaryColor;
	return (
		branding?.colors?.find(
			(color) =>
				color.usage === "primary" ||
				color.name?.toLowerCase().includes("primary"),
		)?.hex ?? null
	);
}

export function hasBrandingData(branding?: BrandingProfile | null): boolean {
	if (!branding) return false;
	return !!(
		branding.primaryColor ||
		branding.secondaryColor ||
		branding.accentColor ||
		branding.primaryColorDark ||
		branding.secondaryColorDark ||
		branding.accentColorDark ||
		branding.backgroundColor ||
		branding.backgroundColorDark ||
		branding.textColor ||
		branding.textColorDark ||
		branding.colors?.length ||
		branding.typography?.fontFamily
	);
}
