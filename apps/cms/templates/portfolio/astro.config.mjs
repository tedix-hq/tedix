import { defineConfig, fontProviders } from "astro/config";
import platform from "./cms.config.mjs";

export default defineConfig({
	...platform,
	i18n: { ...platform.i18n, defaultLocale: "en", fallback: {} },
	fonts: [
		{
			provider: fontProviders.google(),
			name: "Host Grotesk",
			cssVariable: "--font-sans",
			weights: [400, 500, 600],
			styles: ["normal", "italic"],
			fallbacks: ["sans-serif"],
		},
		{
			provider: fontProviders.google(),
			name: "Fragment Mono",
			cssVariable: "--font-mono",
			weights: [400],
			styles: ["normal"],
			fallbacks: ["monospace"],
		},
		// Sites made from the earlier portfolio layout still ask for this one.
		{
			provider: fontProviders.google(),
			name: "Playfair Display",
			cssVariable: "--font-heading",
			weights: [400, 500, 600, 700],
			fallbacks: ["serif"],
		},
	],
});
