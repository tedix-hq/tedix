/**
 * List TypeScript tests that reach the synthetic D1 fixture, including paths
 * through shared setup modules. Run from the repo root with Bun. Pass a
 * fixture's repo-relative path to list its callers even when the test also
 * imports the D1 facade directly.
 */
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, relative } from "node:path";
import {
	isTypeOnlyImport,
	moduleSpecifier,
	parseModule,
	walk,
} from "../oxc-ast";

const root = process.cwd();
const sourceFile = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const testFile = /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/;
const d1 = "packages/db/src/test/d1-facade.ts";
const postgres = [
	"packages/db/src/test/test-postgres.ts",
	"packages/db/src/test/pglite-facade.ts",
];
const tracked = Bun.spawnSync(["git", "ls-files", "-z"]);
if (!tracked.success) throw new Error(tracked.stderr.toString());
const files = new Set(
	tracked.stdout
		.toString()
		.split("\0")
		.filter((file) => sourceFile.test(file) && !file.endsWith(".d.ts")),
);
const importers = new Map<string, Set<string>>();

for (const file of files) {
	const source = readFileSync(file, "utf8");
	if (!source.includes("import") && !source.includes(" from ")) continue;
	const paths = new Set<string>();
	walk(parseModule(file, source), (node) => {
		if (node.type === "ImportDeclaration" && isTypeOnlyImport(node, source))
			return;
		if (node.exportKind === "type") return;
		if (
			node.type === "ImportDeclaration" ||
			node.type === "ImportExpression" ||
			node.type === "ExportNamedDeclaration" ||
			node.type === "ExportAllDeclaration"
		) {
			const path = moduleSpecifier(node);
			if (path) paths.add(path);
		}
	});
	for (const path of paths) {
		let resolution: string;
		try {
			resolution = Bun.resolveSync(path, `${root}/${dirname(file)}`);
		} catch (error) {
			// Runtime bindings and test mocks need not be resolvable by Bun.
			if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND")
				throw error;
			continue;
		}
		if (!isAbsolute(resolution)) continue;
		const target = relative(root, resolution);
		if (!files.has(target)) continue;
		let users = importers.get(target);
		if (!users) importers.set(target, (users = new Set()));
		users.add(file);
	}
}

// Breadth-first through the reverse graph gives one shortest import path to
// each fixture.
function pathsTo(fixtures: string[]) {
	const next = new Map(fixtures.map((file) => [file, ""]));
	for (const [file] of next) {
		for (const user of importers.get(file) ?? []) {
			if (!next.has(user)) next.set(user, file);
		}
	}
	return next;
}

const targets = process.argv.slice(2);
for (const target of targets) {
	if (!files.has(target)) throw new Error(`Unknown source file: ${target}`);
}
const fixturePaths = pathsTo(targets.length ? targets : [d1]);
const postgresPaths = pathsTo(postgres);
for (const file of [...fixturePaths.keys()].sort()) {
	if (!testFile.test(file)) continue;
	const path = [file];
	for (let next = fixturePaths.get(file); next; next = fixturePaths.get(next)) {
		path.push(next);
	}
	// A test that imports both may be a parity test, or a Postgres core
	// test with a D1-only auxiliary store. Inspect the fixture to classify it.
	const postgresImport = postgresPaths.has(file) ? "postgres-import" : "-";
	console.log(`${postgresImport}\t${file}\t${path.slice(1).join(" -> ")}`);
}
