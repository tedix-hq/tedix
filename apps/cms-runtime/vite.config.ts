import path from "node:path";
import { randomBytes } from "node:crypto";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, lazyPlugins } from "vite-plus";

// A fresh build must have a new owner even when the Git SHA did not change.
export const runtimePermitDefines = {
	__CMS_RUNTIME_PERMIT_OWNER__: JSON.stringify(randomBytes(20).toString("hex")),
};

// @emdash-cms/cloudflare/db/do-sql pulls EmDashConfigurationError from the root
// `emdash` package, whose dist chunk statically imports these Astro-only virtual
// modules, and @emdash-cms/cloudflare/sandbox lazily imports emdash/middleware.
// This Worker never reaches that code; without the aliases the build fails to
// resolve them.
export const emdashVirtualStubs = Object.fromEntries(
	[
		"virtual:emdash/build",
		"virtual:emdash/config",
		"virtual:emdash/seed",
		"virtual:emdash/dialect",
		"astro:content",
		"emdash/middleware",
	].map((specifier) => [
		specifier,
		path.resolve(__dirname, "src/emdash-virtual-stubs.ts"),
	]),
);

export default defineConfig({
	define: runtimePermitDefines,
	plugins: lazyPlugins(() => [
		tailwindcss(),
		cloudflare({
			inspectorPort: 19243,
			persistState: { path: path.resolve(__dirname, "../../.wrangler/state") },
		}),
	]),
	resolve: { alias: emdashVirtualStubs },
	server: {
		port: 3015,
	},
});
