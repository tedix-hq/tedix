// Bundles the part of @earendil-works/chord that workspace apps import as
// `tedix:delta` into one dependency-free ES module, kept as text: the browser
// sandbox and the app host both load it as an app module.
import { writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

// The runtime Worker depends on the catalog version; bundle the same one.
const entry = Bun.resolveSync(
	"@earendil-works/chord/delta",
	fileURLToPath(new URL("../../../apps/tedi-runtime", import.meta.url)),
);
const { version } = await Bun.file(
	`${dirname(entry)}/../../package.json`,
).json();
const target = fileURLToPath(
	new URL("../src/generated/tedix-delta-module.ts", import.meta.url),
);
const temporaryEntry = `${dirname(target)}/.tedix-delta-entry.js`;
writeFileSync(
	temporaryEntry,
	`export { appendText, applyImmutable, track } from ${JSON.stringify(entry)};\n`,
);
const result = await Bun.build({
	entrypoints: [temporaryEntry],
	format: "esm",
	target: "browser",
	minify: true,
}).finally(() => Bun.file(temporaryEntry).delete());
if (!result.success) throw new AggregateError(result.logs);
const source = await result.outputs[0]!.text();
if (/\bfrom\s*["']/.test(source))
	throw new Error("The delta module must have no imports");
const banner = `/* @earendil-works/chord ${version} delta, MIT, Copyright (c) 2026 Earendil Inc. */`;
writeFileSync(
	target,
	[
		"// AUTO-GENERATED — do not edit manually.",
		"// Regenerate: bun run --cwd packages/api-contract generate:delta-module",
		"",
		"/** What app files import as `tedix:delta`. */",
		`export const TEDIX_DELTA_MODULE_SOURCE = ${JSON.stringify(`${banner}\n${source}`)};`,
		"",
	].join("\n"),
);
const formatted = Bun.spawnSync(["vp", "fmt", target], {
	stdio: ["inherit", "inherit", "inherit"],
});
if (formatted.exitCode !== 0) process.exit(formatted.exitCode);
