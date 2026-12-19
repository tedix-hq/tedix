import type {
	OrganizationOsTheme,
	OsThemePalette,
} from "@tedix/api-contract/schemas/os-theme";
import {
	organizationColorVariables,
	paletteIsDark,
} from "@tedix/design-tokens/organization-color-palette";
import type { OsThemeMode } from "@/lib/theme";

const UI_FONTS = {
	tedix:
		'"FT Kunst Grotesk", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", sans-serif',
	system: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
	serif: 'ui-serif, Georgia, Cambria, "Times New Roman", serif',
} as const;

const CODE_FONTS = {
	"tedix-mono":
		'"Apercu Mono Pro", "SF Mono", Menlo, Monaco, Consolas, monospace',
	"system-mono": 'ui-monospace, "SF Mono", Menlo, Monaco, Consolas, monospace',
} as const;

const THEME_PROPERTIES = [
	"--background",
	"--foreground",
	"--background-lighter",
	"--background-base",
	"--card",
	"--card-foreground",
	"--popover",
	"--popover-foreground",
	"--primary",
	"--primary-foreground",
	"--secondary",
	"--secondary-foreground",
	"--muted",
	"--muted-foreground",
	"--accent",
	"--accent-foreground",
	"--border",
	"--input",
	"--ring",
	"--tedix-fill",
	"--tedix-fill-hover",
	"--font-sans",
	"--font-mono",
] as const;

const OS_ORGANIZATION_THEME_CACHE_KEY = "tedix-os-organization-theme";

/* Bumped when the compiled shape changes so a stale entry is simply ignored. */
const OS_ORGANIZATION_THEME_CACHE_VERSION = 4;
const CACHE_VERSION = OS_ORGANIZATION_THEME_CACHE_VERSION;

let activeTheme: OrganizationOsTheme | null = null;

interface OrganizationThemeOptions {
	/** Operator's `data-contrast="high"` preference, if already resolved. */
	highContrast?: boolean;
}

export function organizationThemeVariables(
	palette: OsThemePalette,
	theme: Pick<OrganizationOsTheme, "uiFont" | "codeFont">,
	options: OrganizationThemeOptions = {},
): Record<string, string> {
	return {
		...organizationColorVariables(palette, options.highContrast),
		"--font-sans": UI_FONTS[theme.uiFont],
		"--font-mono": CODE_FONTS[theme.codeFont],
	};
}

/**
 * The contrast preference must be known before the palette is compiled, so it
 * is read from the document rather than threaded through the theme controller.
 * `applyOsPreferences` writes `data-contrast` before it touches the theme.
 */
function highContrastEnabled(): boolean {
	return (
		typeof document !== "undefined" &&
		document.documentElement.dataset.contrast === "high"
	);
}

export function applyOrganizationTheme(mode: OsThemeMode): void {
	if (typeof document === "undefined") return;
	const root = document.documentElement;
	if (!activeTheme) {
		for (const property of THEME_PROPERTIES)
			root.style.removeProperty(property);
		// Untenanted documents fall back to the stylesheet's own `color-scheme`.
		root.style.removeProperty("color-scheme");
		delete root.dataset.tenantTheme;
		return;
	}
	const palette = activeTheme[mode];
	const variables = organizationThemeVariables(palette, activeTheme, {
		highContrast: highContrastEnabled(),
	});
	for (const [property, value] of Object.entries(variables)) {
		root.style.setProperty(property, value);
	}
	// One source of truth for polarity: every `light-dark()` in the Kumo bridge
	// resolves off `color-scheme`, while the surface ladder resolves off the
	// palette's luminance. A tenant publishing a light-ish "dark" palette would
	// otherwise get light-ladder surfaces under the dark branch of every mix.
	root.style.setProperty(
		"color-scheme",
		paletteIsDark(palette) ? "dark" : "light",
	);
	root.dataset.tenantTheme = "custom";
}

export function setOrganizationTheme(theme: OrganizationOsTheme | null): void {
	activeTheme = theme;
	if (typeof localStorage !== "undefined") {
		try {
			if (theme) {
				// The cache is only a first-paint flash guard, and `data-contrast`
				// is not on the document until preferences hydrate — so compile it
				// at the standard contrast and let `applyOrganizationTheme` write
				// the high-contrast ladder once the preference is known.
				localStorage.setItem(
					OS_ORGANIZATION_THEME_CACHE_KEY,
					JSON.stringify({
						version: CACHE_VERSION,
						light: {
							variables: organizationThemeVariables(theme.light, theme),
							colorScheme: paletteIsDark(theme.light) ? "dark" : "light",
						},
						dark: {
							variables: organizationThemeVariables(theme.dark, theme),
							colorScheme: paletteIsDark(theme.dark) ? "dark" : "light",
						},
					}),
				);
			} else {
				localStorage.removeItem(OS_ORGANIZATION_THEME_CACHE_KEY);
			}
		} catch {
			// Hardened profiles may expose localStorage but reject access.
		}
	}
	const mode =
		document.documentElement.dataset.mode === "dark" ? "dark" : "light";
	applyOrganizationTheme(mode);
}

/**
 * Resolves the active or cached organization theme variables for `mode` without
 * mutating `document.documentElement`, so a workspace gadget can preview light
 * or dark independently of the Tedix OS shell.
 */
export function organizationThemeVariablesForMode(mode: OsThemeMode): {
	variables: Record<string, string>;
	colorScheme: "light" | "dark";
} | null {
	if (activeTheme) {
		const palette = activeTheme[mode];
		return {
			variables: organizationThemeVariables(palette, activeTheme, {
				highContrast: highContrastEnabled(),
			}),
			colorScheme: paletteIsDark(palette) ? "dark" : "light",
		};
	}
	if (
		typeof localStorage === "undefined" ||
		typeof document === "undefined" ||
		document.documentElement.dataset.tenantTheme !== "custom"
	)
		return null;
	try {
		const raw = localStorage.getItem(OS_ORGANIZATION_THEME_CACHE_KEY);
		if (!raw) return null;
		const cache = JSON.parse(raw) as {
			version?: unknown;
			light?: {
				variables?: Record<string, unknown>;
				colorScheme?: unknown;
			};
			dark?: {
				variables?: Record<string, unknown>;
				colorScheme?: unknown;
			};
		};
		const cached = cache.version === CACHE_VERSION ? cache[mode] : undefined;
		if (!cached?.variables) return null;
		const variables: Record<string, string> = {};
		for (const property of THEME_PROPERTIES) {
			const value = cached.variables[property];
			if (typeof value === "string") variables[property] = value;
		}
		return {
			variables,
			colorScheme: cached.colorScheme === "dark" ? "dark" : "light",
		};
	} catch {
		return null;
	}
}

/** Restores the last server-validated compiled profile before React mounts. */
export function hydrateCachedOrganizationTheme(mode: OsThemeMode): void {
	if (typeof localStorage === "undefined" || typeof document === "undefined")
		return;
	try {
		const raw = localStorage.getItem(OS_ORGANIZATION_THEME_CACHE_KEY);
		if (!raw) return;
		type CachedMode = {
			variables?: Record<string, unknown>;
			colorScheme?: unknown;
		};
		const cache = JSON.parse(raw) as {
			version?: unknown;
			light?: CachedMode;
			dark?: CachedMode;
		};
		const cached = cache.version === CACHE_VERSION ? cache[mode] : undefined;
		const variables = cached?.variables;
		if (!variables) return;
		for (const property of THEME_PROPERTIES) {
			const value = variables[property];
			if (typeof value === "string") {
				document.documentElement.style.setProperty(property, value);
			}
		}
		if (cached.colorScheme === "dark" || cached.colorScheme === "light") {
			document.documentElement.style.setProperty(
				"color-scheme",
				cached.colorScheme,
			);
		}
		document.documentElement.dataset.tenantTheme = "custom";
	} catch {
		try {
			localStorage.removeItem(OS_ORGANIZATION_THEME_CACHE_KEY);
		} catch {
			// Storage can be blocked entirely; keep booting with the default theme.
		}
	}
}
