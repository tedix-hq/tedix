/* Shared public-page tokens and base styles aligned with ./public.css.
 * Kept as a plain TypeScript string so Cloudflare Workers, Vite, Vitest,
 * Node, and standalone Bun CLI binaries can inline it without bundler-specific
 * CSS loaders. `design-tokens.test.ts` enforces exact parity with `public.css`. */
export const PUBLIC_PAGE_FONT_SANS =
	'"FT Kunst Grotesk", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", sans-serif';

export const PUBLIC_PAGE_FONT_MONO =
	'"Apercu Mono Pro", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

export const PUBLIC_PAGE_TOKENS_CSS = `:root {
	color-scheme: light dark;
	--public-font-body: "Raleway", ui-sans-serif, system-ui, sans-serif;
	--public-font-display: "Comfortaa", ui-rounded, system-ui, sans-serif;
	--public-action: light-dark(#7c3aed, #6d28d9);
	--color-bg: light-dark(#fbfbfb, #030303);
	--color-text: light-dark(#171717, #f5f5f5);
	--color-text-secondary: light-dark(#606060, #b0b0b0);
	--color-border: light-dark(#e9e9e9, #262626);
	--color-surface: light-dark(#ffffff, #0f0f0f);
	--color-bg-subtle: light-dark(#f5f5f5, #262626);
	--color-brand-50: light-dark(#f5f3ff, #211a2d);
	--color-brand-500: light-dark(#9061ff, #a68bff);
	--color-brand-600: light-dark(#7c3aed, #a68bff);
	--color-brand-700: light-dark(#6d28d9, #c4b5fd);
	--color-danger: light-dark(#b42318, #f2776b);
}`;

export const PUBLIC_PAGE_BASE_CSS = `${PUBLIC_PAGE_TOKENS_CSS}
* { box-sizing: border-box; }
body {
	margin: 0;
	background: var(--color-bg);
	color: var(--color-text);
	font-family: ${PUBLIC_PAGE_FONT_SANS};
}
:focus-visible {
	outline: 2px solid var(--color-brand-600);
	outline-offset: 2px;
}`;

export function publicPageStyles(pageCss = ""): string {
	const trimmed = pageCss.trim();
	return trimmed ? `${PUBLIC_PAGE_BASE_CSS}\n${trimmed}` : PUBLIC_PAGE_BASE_CSS;
}
