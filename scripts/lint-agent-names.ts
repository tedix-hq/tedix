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
	type Program,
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
	"lane-step-parsers.ts",
	"lane-transcript-parsers.ts",
	"devin-lane-thread.ts",
	"devin-work-bridge.ts",
	"devin-work-result.ts",
	"host-ancestry.ts",
	"opencode-config.ts",
	"opencode-lane-env.ts",
	"tedi-lane-turn.ts",
	"t3.ts",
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

type Reference = { node: AstNode; module: SourceModule };
type SourceModule = {
	path: string;
	source: string;
	program: Program;
	scopes: WeakMap<AstNode, Scope>;
};
type Scope = { parent?: Scope; bindings: Map<string, AstNode | null> };

function isAstNode(value: unknown): value is AstNode {
	return typeof value === "object" && value !== null && "type" in value;
}

function identifier(node: unknown): string | undefined {
	const ast = node as AstNode | undefined | null;
	return ast?.type === "Identifier" ? (ast.name as string) : undefined;
}

function indexScopes(program: Program): SourceModule["scopes"] {
	const scopes: SourceModule["scopes"] = new WeakMap();
	const root: Scope = { bindings: new Map() };

	function bindPattern(pattern: AstNode, scope: Scope): void {
		const name = identifier(pattern);
		if (name) scope.bindings.set(name, null);
		switch (pattern.type) {
			case "ArrayPattern":
			case "ObjectPattern":
				for (const child of childNodes(pattern)) bindPattern(child, scope);
				break;
			case "Property":
				bindPattern(pattern.value as AstNode, scope);
				break;
			case "AssignmentPattern":
				bindPattern(pattern.left as AstNode, scope);
				break;
			case "RestElement":
				bindPattern(pattern.argument as AstNode, scope);
				break;
		}
	}

	function visit(node: AstNode, scope: Scope, functionScope: Scope): void {
		const name = identifier(node.id);
		if (
			name &&
			(node.type === "FunctionDeclaration" || node.type === "ClassDeclaration")
		) {
			scope.bindings.set(name, null);
		}
		switch (node.type) {
			case "FunctionDeclaration":
			case "FunctionExpression":
			case "ArrowFunctionExpression":
				scope = functionScope = { parent: scope, bindings: new Map() };
				if (name) scope.bindings.set(name, null);
				for (const parameter of node.params as AstNode[]) {
					bindPattern(parameter, scope);
				}
				break;
			case "BlockStatement":
			case "SwitchStatement":
			case "ForStatement":
			case "ForOfStatement":
			case "ForInStatement":
				scope = { parent: scope, bindings: new Map() };
				break;
			case "CatchClause":
				scope = { parent: scope, bindings: new Map() };
				if (node.param) bindPattern(node.param as AstNode, scope);
				break;
			case "VariableDeclaration":
				for (const declaration of node.declarations as AstNode[]) {
					const target = node.kind === "var" ? functionScope : scope;
					const name = identifier(declaration.id);
					if (name && node.kind === "const") {
						target.bindings.set(name, (declaration.init as AstNode) ?? null);
					} else {
						bindPattern(declaration.id as AstNode, target);
					}
				}
				break;
			case "ImportDeclaration":
				if (node.importKind === "type") break;
				for (const specifier of node.specifiers as AstNode[]) {
					const local = identifier(specifier.local);
					if (local && specifier.importKind !== "type") {
						scope.bindings.set(local, specifier);
					}
				}
				break;
		}
		scopes.set(node, scope);
		for (const child of childNodes(node)) visit(child, scope, functionScope);
	}

	visit(program, root, root);
	return scopes;
}

function createSourceReader() {
	const modules = new Map<string, SourceModule>();
	return (path: string): SourceModule => {
		const cached = modules.get(path);
		if (cached) return cached;
		const source = readFileSync(path, "utf8");
		const program = parseModule(path, source);
		const module = { path, source, program, scopes: indexScopes(program) };
		modules.set(path, module);
		return module;
	};
}

function staticValues(readModule: ReturnType<typeof createSourceReader>) {
	function importedModule(
		module: SourceModule,
		source: AstNode,
	): SourceModule | undefined {
		const specifier = moduleSpecifier(source);
		const target = specifier && resolveLocalImport(module.path, specifier);
		return target ? readModule(target) : undefined;
	}

	function exportedValue(
		module: SourceModule,
		name: string,
		seen: Set<AstNode>,
	): Reference | undefined {
		for (const statement of module.program.body) {
			if (seen.has(statement) || statement.exportKind === "type") continue;
			if (statement.type === "ExportDefaultDeclaration" && name === "default") {
				return resolveValue(
					{ node: statement.declaration as AstNode, module },
					seen,
				);
			}
			if (
				statement.type !== "ExportNamedDeclaration" &&
				statement.type !== "ExportAllDeclaration"
			)
				continue;

			const next = new Set(seen).add(statement);
			if (statement.type === "ExportAllDeclaration" && !statement.exported) {
				const target = importedModule(module, statement);
				const value = target && exportedValue(target, name, next);
				if (value) return value;
			}
			const declaration = statement.declaration as AstNode | null;
			if (
				declaration?.type === "VariableDeclaration" &&
				declaration.kind === "const"
			) {
				for (const binding of declaration.declarations as AstNode[]) {
					if (identifier(binding.id) === name && binding.init) {
						return resolveValue(
							{ node: binding.init as AstNode, module },
							next,
						);
					}
				}
			}
			for (const specifier of (statement.specifiers ?? []) as AstNode[]) {
				if (
					specifier.exportKind === "type" ||
					identifier(specifier.exported) !== name
				)
					continue;
				const local = specifier.local as AstNode;
				const localName = identifier(local) ?? stringValue(local);
				if (!statement.source)
					return resolveValue({ node: local, module }, next);
				const target = importedModule(module, statement);
				return target && localName
					? exportedValue(target, localName, next)
					: undefined;
			}
		}
	}

	function importTarget(
		module: SourceModule,
		binding: AstNode,
	): SourceModule | undefined {
		const statement = module.program.body.find(
			(entry) =>
				entry.type === "ImportDeclaration" &&
				(entry.specifiers as AstNode[]).includes(binding),
		);
		return statement && importedModule(module, statement);
	}

	function resolveValue(
		{ node, module }: Reference,
		seen: Set<AstNode>,
	): Reference | undefined {
		node = unwrapExpression(node);
		if (seen.has(node)) return undefined;
		seen.add(node);
		const name = identifier(node);
		if (name) {
			let scope = module.scopes.get(node);
			while (scope && !scope.bindings.has(name)) scope = scope.parent;
			const binding = scope?.bindings.get(name);
			if (!binding) return undefined;
			if (
				binding.type === "ImportSpecifier" ||
				binding.type === "ImportDefaultSpecifier"
			) {
				const imported = binding.imported as AstNode;
				const importName =
					binding.type === "ImportDefaultSpecifier"
						? "default"
						: (identifier(imported) ?? stringValue(imported));
				const target = importTarget(module, binding);
				return target && importName
					? exportedValue(target, importName, seen)
					: undefined;
			}
			return resolveValue({ node: binding, module }, seen);
		}
		if (node.type === "MemberExpression") {
			const object = resolveValue(
				{ node: node.object as AstNode, module },
				seen,
			);
			const property = node.property as AstNode;
			const key = node.computed ? stringValue(property) : identifier(property);
			if (!object || key === undefined) return undefined;
			if (object.node.type === "ImportNamespaceSpecifier") {
				const target = importTarget(object.module, object.node);
				return target && exportedValue(target, key, seen);
			}
			if (object.node.type !== "ObjectExpression") return undefined;
			for (const entry of [
				...(object.node.properties as AstNode[]),
			].reverse()) {
				const name = propertyKeyName(entry);
				if (name === undefined) return undefined; // A spread or computed property can override the key.
				if (name === key && entry.kind === "init") {
					return resolveValue(
						{ node: entry.value as AstNode, module: object.module },
						seen,
					);
				}
			}
		}
		return { node, module };
	}

	return (module: SourceModule, node: AstNode) =>
		stringValue(resolveValue({ node, module }, new Set())?.node);
}

function comparisonSignatures(
	module: SourceModule,
	agentNames: ReadonlySet<string>,
	staticString: ReturnType<typeof staticValues>,
): string[] {
	const { program, source } = module;
	const signatures: string[] = [];
	function agentName(node: AstNode): string | undefined {
		const value = staticString(module, node);
		return value &&
			(agentNames.has(value) || CONFIGURED_EXECUTOR_RE.test(value))
			? value
			: undefined;
	}

	function expressionText(node: AstNode): string {
		const expression = unwrapExpression(node);
		return source.slice(expression.start, expression.end).replace(/\s+/g, " ");
	}

	function operandText(node: AstNode, name: string | undefined): string {
		const text = expressionText(node);
		if (!name) return text;
		return stringValue(unwrapExpression(node)) !== undefined
			? JSON.stringify(name)
			: `${text} [${JSON.stringify(name)}]`;
	}

	function controlContext(node: AstNode, field: string): string {
		if (node.type === "LogicalExpression" && field === "right") {
			return `(${expressionText(node.left as AstNode)} ${node.operator})`;
		}
		if (field === "consequent" || field === "alternate" || field === "body") {
			const test = node.test as AstNode | undefined;
			if (test) return `(${expressionText(test)})`;
		}
		return "";
	}

	function visit(node: AstNode, scope: string, slot: string): void {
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
					`${scope}${operandText(left, leftName)} ${node.operator} ${operandText(right, rightName)} @ ${slot}`,
				);
			}
		}
		if (node.type === "SwitchCase" && node.test) {
			const test = node.test as AstNode;
			const name = agentName(test);
			if (name)
				signatures.push(`${scope}case ${operandText(test, name)} @ ${slot}`);
		}

		for (const [field, value] of Object.entries(node)) {
			const path = `${slot}/${node.type}.${field}${controlContext(node, field)}`;
			if (isAstNode(value)) visit(value, scope, path);
			if (!Array.isArray(value)) continue;
			value.forEach((child, index) => {
				if (!isAstNode(child)) return;
				// Statement lists can grow without moving a comparison into a
				// different branch. Identical signatures still count separately.
				if (
					node.type === "Program" ||
					node.type === "BlockStatement" ||
					node.type === "StaticBlock" ||
					node.type === "SwitchStatement" ||
					node.type === "SwitchCase" ||
					node.type === "VariableDeclaration"
				) {
					const declaration =
						(child.declaration as AstNode | undefined) ?? child;
					const name = identifier(declaration.id);
					visit(child, scope, name ? `${path}[${name}]` : path);
				} else if (
					node.type === "ClassBody" &&
					propertyKeyName(child) !== undefined
				) {
					visit(
						child,
						scope,
						`${path}[${child.static ? "static " : ""}${child.kind ?? child.type} ${propertyKeyName(child)}]`,
					);
				} else {
					visit(child, scope, `${path}[${index}]`);
				}
			});
		}
	}

	visit(program, "", "");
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
	const readModule = createSourceReader();
	const staticString = staticValues(readModule);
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
		const module = readModule(path);
		const comparisons = comparisonSignatures(module, names, staticString);
		if (comparisons.length) findings[rel] = comparisons;
		for (const specifier of localImports(module.program)) {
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
	{ allowRemovals = false } = {},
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
		if (allowRemovals) continue;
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
	const baseline: AgentNameBaseline = JSON.parse(
		readFileSync(baselinePath, "utf8"),
	);
	const update = process.argv.includes("--update-baseline");
	const failures = checkAgainstBaseline(actual, baseline, {
		allowRemovals: update,
	});
	if (failures.length) {
		console.error(failures.join("\n"));
		process.exit(1);
	}
	if (update) {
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
	console.log("lint-agent-names: ok");
}
