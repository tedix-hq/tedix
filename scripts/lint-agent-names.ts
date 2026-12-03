#!/usr/bin/env bun

/**
 * The CLI runner must use adapter capabilities and traits instead of branching
 * on agent names. Scan the local import graph from runner entrypoints up to
 * adapter and host-integration boundaries. Compare findings individually to
 * the legacy baseline; regenerate it only when removing legacy findings.
 */

import {
	existsSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type AstNode,
	childNodes,
	moduleSpecifier,
	parseModule,
	propertyKeyName,
	stringValue,
	walk,
} from "./oxc-ast";

const REPO_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const CLI_SRC = "packages/cli/src";
const BASELINE_REL = "scripts/agent-names-baseline.json";

const RUNNER_SEED_RE =
	/^(?:lane|supervise|agent-(?:runtime|adapter|process|options|failure|unavailable)|runner-|dispatch|lease-renewer).*\.tsx?$/;
const ADAPTER_RE = /^([a-z0-9-]+)-agent-adapter\.ts$/;
const CONFIGURED_EXECUTOR_RE = /^local-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TEST_SOURCE_RE = /\.(?:test|spec|test-support|fixture)\.tsx?$/;

// Provider-specific implementation files outside the generic runner. An
// ordinary runner helper does not become exempt by ending in "-config", etc.
const HOST_BOUNDARIES = new Set([
	"acp-agents.ts",
	"acp-lane-adapter.ts",
	"acp-lane-session.ts",
	"acp-model.ts",
	"acp-process.ts",
	"agent-host-grant.ts",
	"agent-host-remove.ts",
	"agent-host-setup.ts",
	"agent-traits.ts",
	"antigravity-config.ts",
	"antigravity-lane-thread.ts",
	"antigravity-stream.ts",
	"claude-lane-thread.ts",
	"codex-lane-thread.ts",
	"codex-thread.ts",
	"cursor-config.ts",
	"devin-config.ts",
	"devin-lane-security.ts",
	"devin-lane-thread.ts",
	"devin-work-bridge.ts",
	"devin-work-result.ts",
	"host-ancestry.ts",
	"opencode-config.ts",
	"opencode-lane-env.ts",
	"tedi-lane-turn.ts",
	"thread-host.ts",
]);

function unwrapExpression(node: AstNode): AstNode {
	switch (node.type) {
		case "ParenthesizedExpression":
		case "TSAsExpression":
		case "TSNonNullExpression":
		case "TSSatisfiesExpression":
		case "TSTypeAssertion":
			return unwrapExpression(node.expression as AstNode);
		default:
			return node;
	}
}

function declarationInitializer(
	path: string,
	name: string,
): AstNode | undefined {
	if (!existsSync(path)) return undefined;
	let initializer: AstNode | undefined;
	walk(parseModule(path, readFileSync(path, "utf8")), (node) => {
		if (
			node.type === "VariableDeclarator" &&
			(node.id as AstNode).name === name &&
			node.init
		) {
			initializer = unwrapExpression(node.init as AstNode);
		}
	});
	if (!initializer) throw new Error(`${path}: cannot find ${name}`);
	return initializer;
}

export function discoverAgentNames(repoRoot = REPO_ROOT): string[] {
	const names = new Set<string>();
	const schema = declarationInitializer(
		join(repoRoot, "packages/api-contract/src/schemas/local-executor.ts"),
		"BuiltInLocalExecutorSchema",
	);
	if (schema) {
		const argument = (schema.arguments as AstNode[] | undefined)?.[0];
		const entries = argument && unwrapExpression(argument);
		if (entries?.type !== "ArrayExpression") {
			throw new Error("Expected a literal array in BuiltInLocalExecutorSchema");
		}
		for (const entry of entries.elements as Array<AstNode | null>) {
			const name = entry && stringValue(unwrapExpression(entry));
			if (!name)
				throw new Error(
					"Expected a literal agent name in BuiltInLocalExecutorSchema",
				);
			names.add(name);
		}
	}

	const src = join(repoRoot, CLI_SRC);
	for (const [file, variable] of [
		["acp-agents.ts", "acpAgents"],
		["agent-traits.ts", "TRAITS"],
	] as const) {
		const registry = declarationInitializer(join(src, file), variable);
		if (!registry) continue;
		if (registry.type !== "ObjectExpression") {
			throw new Error(`${file}: expected a literal agent registry`);
		}
		for (const property of registry.properties as AstNode[]) {
			const name = propertyKeyName(property);
			if (!name) throw new Error(`${file}: expected a literal agent key`);
			names.add(name);
		}
	}

	if (existsSync(src)) {
		for (const entry of readdirSync(src, { withFileTypes: true })) {
			if (!entry.isFile()) continue;
			const name = ADAPTER_RE.exec(entry.name)?.[1];
			if (name && name !== "acp") names.add(name);
		}
	}
	return [...names].sort();
}

const EQUALITY_OPERATORS = new Set(["==", "===", "!=", "!=="]);

function comparisonSignatures(
	program: AstNode,
	source: string,
	agentNames: ReadonlySet<string>,
): string[] {
	const signatures: string[] = [];
	function agentName(node: AstNode): string | undefined {
		const value = stringValue(unwrapExpression(node));
		return value &&
			(agentNames.has(value) || CONFIGURED_EXECUTOR_RE.test(value))
			? value
			: undefined;
	}

	function expressionText(node: AstNode): string {
		const expression = unwrapExpression(node);
		return source.slice(expression.start, expression.end).replace(/\s+/g, " ");
	}

	function visit(node: AstNode, scope: string): void {
		if (
			node.type === "FunctionDeclaration" ||
			node.type === "FunctionExpression" ||
			node.type === "VariableDeclarator"
		) {
			const name = (node.id as AstNode | null)?.name;
			if (typeof name === "string") scope += `${name} > `;
		}
		if (node.type === "SwitchStatement") {
			scope += `switch (${expressionText(node.discriminant as AstNode)}) > `;
		}

		if (
			node.type === "BinaryExpression" &&
			EQUALITY_OPERATORS.has(node.operator as string)
		) {
			const left = node.left as AstNode;
			const right = node.right as AstNode;
			const leftName = agentName(left);
			const rightName = agentName(right);
			if (leftName || rightName) {
				signatures.push(
					`${scope}${leftName ? JSON.stringify(leftName) : expressionText(left)} ${node.operator} ${rightName ? JSON.stringify(rightName) : expressionText(right)}`,
				);
			}
		}
		if (node.type === "SwitchCase" && node.test) {
			const name = agentName(node.test as AstNode);
			if (name) signatures.push(`${scope}case ${JSON.stringify(name)}`);
		}

		for (const child of childNodes(node)) visit(child, scope);
	}

	visit(program, "");
	return signatures.sort();
}

function resolveLocalImport(
	fromFile: string,
	specifier: string,
): string | undefined {
	if (!specifier.startsWith("./") && !specifier.startsWith("../"))
		return undefined;
	const base = resolve(dirname(fromFile), specifier);
	const stem = base.replace(/\.jsx?$/, "");
	return [
		base,
		`${stem}.ts`,
		`${stem}.tsx`,
		join(base, "index.ts"),
		join(base, "index.tsx"),
	].find(
		(candidate) =>
			/\.tsx?$/.test(candidate) &&
			existsSync(candidate) &&
			statSync(candidate).isFile(),
	);
}

function localImports(program: AstNode): string[] {
	const imports: string[] = [];
	walk(program, (node) => {
		switch (node.type) {
			case "ImportDeclaration":
			case "ImportExpression":
			case "ExportNamedDeclaration":
			case "ExportAllDeclaration": {
				const specifier = moduleSpecifier(node);
				if (specifier) imports.push(specifier);
				break;
			}
		}
	});
	return imports;
}

export type AgentNameBaseline = Record<string, string[]>;

export function scan(repoRoot = REPO_ROOT): AgentNameBaseline {
	const src = join(repoRoot, CLI_SRC);
	if (!existsSync(src)) return {};

	const names = new Set(discoverAgentNames(repoRoot));
	const queue = readdirSync(src, { withFileTypes: true })
		.filter((entry) => entry.isFile() && RUNNER_SEED_RE.test(entry.name))
		.map((entry) => join(src, entry.name));
	const visited = new Set<string>();
	const findings: AgentNameBaseline = {};

	for (const path of queue) {
		if (visited.has(path)) continue;
		visited.add(path);
		const file = relative(src, path).replace(/\\/g, "/");
		if (
			file.startsWith("../") ||
			isAbsolute(file) ||
			HOST_BOUNDARIES.has(file) ||
			ADAPTER_RE.test(file) ||
			/^(?:hooks|integrations|fixtures)\//.test(file) ||
			TEST_SOURCE_RE.test(file)
		)
			continue;

		const rel = `${CLI_SRC}/${file}`;
		const source = readFileSync(path, "utf8");
		const program = parseModule(rel, source);
		const comparisons = comparisonSignatures(program, source, names);
		if (comparisons.length) findings[rel] = comparisons;
		for (const specifier of localImports(program)) {
			const target = resolveLocalImport(path, specifier);
			if (target) queue.push(target);
		}
	}

	return Object.fromEntries(
		Object.entries(findings).sort(([left], [right]) =>
			left.localeCompare(right),
		),
	);
}

function multisetCounts(items: readonly string[]): Map<string, number> {
	const map = new Map<string, number>();
	for (const item of items) map.set(item, (map.get(item) ?? 0) + 1);
	return map;
}

export function checkAgainstBaseline(
	actual: AgentNameBaseline,
	baseline: AgentNameBaseline,
): string[] {
	const failures: string[] = [];
	const files = new Set([...Object.keys(actual), ...Object.keys(baseline)]);
	for (const file of [...files].sort()) {
		const actualCounts = multisetCounts(actual[file] ?? []);
		const baselineCounts = multisetCounts(baseline[file] ?? []);
		for (const [sig, count] of actualCounts) {
			const allowed = baselineCounts.get(sig) ?? 0;
			if (count > allowed) {
				failures.push(
					`${file}: disallowed agent-name comparison (${count} found, ${allowed} baselined): ${sig}. Use an adapter capability or a trait in packages/cli/src/agent-traits.ts.`,
				);
			}
		}
		for (const [sig, allowed] of baselineCounts) {
			const count = actualCounts.get(sig) ?? 0;
			if (count < allowed) {
				failures.push(
					`${file}: stale baseline entry (${count} left, ${allowed} baselined): ${sig}. Run bun scripts/lint-agent-names.ts --update-baseline.`,
				);
			}
		}
	}
	return failures;
}

if (import.meta.main) {
	const baselinePath = join(REPO_ROOT, BASELINE_REL);
	const actual = scan(REPO_ROOT);
	if (process.argv.includes("--update-baseline")) {
		writeFileSync(baselinePath, `${JSON.stringify(actual, null, "\t")}\n`);
		const total = Object.values(actual).reduce(
			(sum, list) => sum + list.length,
			0,
		);
		console.log(
			`agent-names baseline written (${Object.keys(actual).length} files, ${total} comparisons)`,
		);
		process.exit(0);
	}
	const baseline: AgentNameBaseline = JSON.parse(
		readFileSync(baselinePath, "utf8"),
	);
	const failures = checkAgainstBaseline(actual, baseline);
	if (failures.length) {
		console.error(failures.join("\n"));
		process.exit(1);
	}
	console.log("lint-agent-names: ok");
}
