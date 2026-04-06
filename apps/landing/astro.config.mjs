import cloudflare from "@astrojs/cloudflare";
import react from "@astrojs/react";
import sitemap from "@astrojs/sitemap";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, fontProviders } from "astro/config";

// https://astro.build/config
export default defineConfig({
	site: "https://tedix.dev",
	output: "server",
	prefetch: {
		defaultStrategy: "viewport",
	},
	image: {
		layout: "constrained",
		responsiveStyles: true,
	},
	adapter: cloudflare({
		sessions: { enabled: false },
	}),
	integrations: [
		react(),
		sitemap({
			// Exclude unused namespaces to reduce XML bloat
			namespaces: {
				news: false,
				video: false,
			},
		}),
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
