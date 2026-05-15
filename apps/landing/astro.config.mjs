import cloudflare from "@astrojs/cloudflare";
import react from "@astrojs/react";
// @astrojs/sitemap removed — replaced by custom dynamic sitemaps:
// sitemap-index.xml.ts, sitemap-blog.xml.ts, sitemap-apps.xml.ts
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, fontProviders } from "astro/config";

// https://astro.build/config
export default defineConfig({
	site: "https://tedix.dev",
	output: "server",
	trailingSlash: "always",
	i18n: {
		defaultLocale: "en",
		locales: ["en", "de", "es"],
		routing: {
			prefixDefaultLocale: false,
		},
	},
	prefetch: {
		defaultStrategy: "viewport",
	},
	image: {
		layout: "constrained",
		responsiveStyles: true,
	},
	adapter: cloudflare({
		sessions: { enabled: false },
		imageService: "passthrough",
		inspectorPort: 9233,
	}),
	integrations: [
		react(),
	],
	fonts: [
		{
			provider: fontProviders.google(),
			name: "Raleway",
			cssVariable: "--font-raleway",
			weights: ["100 900"],
			styles: ["normal", "italic"],
			fallbacks: ["ui-sans-serif", "system-ui", "sans-serif"],
		},
		{
			provider: fontProviders.google(),
			name: "Comfortaa",
			cssVariable: "--font-comfortaa",
			weights: ["300 700"],
			styles: ["normal"],
			fallbacks: ["ui-rounded", "system-ui", "sans-serif"],
		},
	],
	vite: {
		plugins: [tailwindcss()],
		resolve: {
			dedupe: ["react", "react-dom"],
		},
		server: {
			// Allow cloudflared tunnel domains
			allowedHosts: ["tedi.studio", ".tedi.studio"],
		},
		ssr: {
			// Allow workspace packages to be processed
			noExternal: ["@tedix/ui", "@tedix/widget-ui", "@tedix/db", "@tedix/api-client", "@tedix/api-contract"],
		},
	},
});
