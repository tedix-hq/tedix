import type { WorkflowCapabilities } from "./skill-tool-metadata";
import type { SkillValidationIssue } from "./skill-validation";
import {
	ambientGlobalCallName,
	childAstNodes,
	collectEagerSideEffects,
	collectTopLevelBindings,
	findDefaultExportValue,
	findRunFunction,
	isAstNode,
	isStepDoCall,
	isTypeOnlyModuleTransfer,
	nodeArray,
	parseWorkflowModule,
	resolveObjectExpression,
	walkAst,
	type WorkflowAstNode,
} from "./workflow-ast";

/**
 * Validate a workflow source file. Checks run over the TypeScript AST from
 * `@babel/parser` (pure JS, safe inside the Worker bundle); they remain
 * authoring feedback, not the runtime trust boundary — the Loader capability
 * sandbox and injected step-context gates stay authoritative for execution.
 */
export function validateWorkflowSource(
	source: string,
	filePath: string,
	capabilities: WorkflowCapabilities,
): SkillValidationIssue[] {
	const errors: SkillValidationIssue[] = [];
	const path = `files["${filePath}"]`;

	// 0. WORKFLOW_HEADER_COMMENT_CLOSED_EARLY — a leading `/* tedix ... */`
	// manifest comment ends at the FIRST close marker, so a cron such as
	// "*/5 * * * *" inside it turns the rest of the header into code and the
	// run dies with `SyntaxError: Unexpected token`. Comment trivia is not
	// part of the AST, so this check stays lexical.
	const headerIssue = detectPrematureHeaderClose(source);
	if (headerIssue) {
		errors.push({
			code: "WORKFLOW_HEADER_COMMENT_CLOSED_EARLY",
			message: headerIssue,
			path,
		});
	}

	const { body, syntaxError } = parseWorkflowModule(source);
	if (syntaxError) {
		// The runner compiles this snapshot with sucrase; a source that cannot
		// parse can never execute, so surface it as an authoring diagnostic.
		errors.push({
			code: "WORKFLOW_SOURCE_SYNTAX_ERROR",
			message: `Workflow source does not parse as a TypeScript module: ${syntaxError}`,
			path,
		});
	}

	const bindings = collectTopLevelBindings(body);

	// 1. WORKFLOW_NO_DEFAULT_EXPORT / 2. WORKFLOW_DEFAULT_NOT_OBJECT — the
	// default export must be an object with a callable `run`. Identifier
	// references resolve through top-level bindings, so `export default
	// workflow` on a literal object no longer reads as unverifiable.
	const exported = findDefaultExportValue(body);
	if (!exported) {
		errors.push({
			code: "WORKFLOW_NO_DEFAULT_EXPORT",
			message:
				"Workflow module must have a default export (the workflow object).",
			path,
		});
	} else {
		const defaultObject = resolveObjectExpression(exported, bindings);
		if (!defaultObject) {
			errors.push({
				code: "WORKFLOW_DEFAULT_NOT_OBJECT",
				message:
					"Could not statically verify default export is an object literal with `run`. Inline the object: `export default { async run(event, step, env) { ... } }`.",
				path,
			});
		} else {
			const run = findRunFunction(defaultObject, bindings);
			if (!run) {
				errors.push({
					code: "WORKFLOW_DEFAULT_NOT_OBJECT",
					message:
						"Default export must be an object with an async `run` method.",
					path,
				});
			} else {
				// 3. WORKFLOW_RUN_SIGNATURE_INVALID — (event, step) or
				// (event, step, env); destructured/rest params are rejected.
				const params = nodeArray(run, "params");
				const validArity = params.length === 2 || params.length === 3;
				if (!validArity || params.some((p) => p.type !== "Identifier")) {
					errors.push({
						code: "WORKFLOW_RUN_SIGNATURE_INVALID",
						message:
							"`run` method must take (event, step) or (event, step, env). Other signatures are rejected.",
						path,
					});
				}
			}
		}
	}

	// 4. WORKFLOW_DYNAMIC_IMPORT — value-position `import(...)` calls. The
	// type-position `import("…")` annotation is a TSImportType node, which
	// correctly no longer trips this check.
	let hasDynamicImport = false;
	for (const stmt of body) {
		walkAst(stmt, (node) => {
			if (
				node.type === "ImportExpression" ||
				(node.type === "CallExpression" &&
					isAstNode(node.callee) &&
					node.callee.type === "Import")
			) {
				hasDynamicImport = true;
			}
		});
	}
	if (hasDynamicImport) {
		errors.push({
			code: "WORKFLOW_DYNAMIC_IMPORT",
			message: "Dynamic `import(...)` calls are not allowed in workflow code.",
			path,
		});
	}

	// Runtime imports cross the Worker Loader boundary. Tenant code may import
	// Cloudflare's workflow error primitive, but it must never import the loader
	// environment (`cloudflare:workers`), raw sockets, Node builtins, or arbitrary
	// packages. `import type` is erased by sucrase and is therefore safe — as is
	// a declaration whose specifiers are all type-only.
	for (const stmt of body) {
		walkAst(stmt, (node) => {
			if (
				node.type !== "ImportDeclaration" &&
				node.type !== "ExportNamedDeclaration" &&
				node.type !== "ExportAllDeclaration"
			) {
				return;
			}
			const specifier = node.source;
			if (!isAstNode(specifier) || specifier.type !== "StringLiteral") return;
			if (isTypeOnlyModuleTransfer(node)) return;
			if (specifier.value === "cloudflare:workflows") return;
			errors.push({
				code: "WORKFLOW_RUNTIME_IMPORT_NOT_ALLOWED",
				message: `Runtime module "${String(specifier.value)}" is not allowed. Tenant workflows may load runtime values only from "cloudflare:workflows"; use erased \`import type\` declarations for types.`,
				path,
			});
		});
	}
	let hasCommonJsRequire = false;
	let hasEvalOrFunction = false;
	for (const stmt of body) {
		walkAst(stmt, (node) => {
			if (ambientGlobalCallName(node) === "require") {
				hasCommonJsRequire = true;
			}
			if (
				ambientGlobalCallName(node) === "eval" ||
				(node.type === "NewExpression" &&
					ambientGlobalCallName(node) === "Function")
			) {
				hasEvalOrFunction = true;
			}
		});
	}
	if (hasCommonJsRequire) {
		errors.push({
			code: "WORKFLOW_RUNTIME_IMPORT_NOT_ALLOWED",
			message: "CommonJS require() is not allowed in tenant workflow source.",
			path,
		});
	}

	// 5. WORKFLOW_EVAL_OR_FUNCTION — eval() or new Function()
	if (hasEvalOrFunction) {
		errors.push({
			code: "WORKFLOW_EVAL_OR_FUNCTION",
			message:
				"`eval()` and `new Function()` are not allowed anywhere in workflow code.",
			path,
		});
	}

	// 6. WORKFLOW_TOP_LEVEL_SIDE_EFFECT — fetch/setTimeout/setInterval/Worker/
	// XMLHttpRequest/EventSource evaluated at module load.
	const sideEffectLabels: Record<string, string> = {
		fetch: "fetch()",
		setTimeout: "setTimeout()",
		setInterval: "setInterval()",
		Worker: "new Worker()",
		XMLHttpRequest: "new XMLHttpRequest()",
		EventSource: "new EventSource()",
	};
	const sideEffectHits = new Set<string>();
	for (const stmt of body) {
		collectEagerSideEffects(
			stmt,
			sideEffectHits,
			new Set(Object.keys(sideEffectLabels)),
			sideEffectLabels,
		);
	}
	for (const label of Object.values(sideEffectLabels)) {
		if (sideEffectHits.has(label)) {
			errors.push({
				code: "WORKFLOW_TOP_LEVEL_SIDE_EFFECT",
				message: `Top-level ${label} is not allowed. Move side effects inside the \`run\` function or a helper called from \`run\`.`,
				path,
			});
		}
	}

	// 7. Ambient fetch needs BOTH explicit network authority and a durable
	// `step.do` boundary. The lexical placement check is intentionally
	// conservative: helpers containing fetch cannot be proven to run only from a
	// step and should instead receive already-fetched data or inline the call.
	let hasFetch = false;
	let hasFetchOutsideStep = false;
	const scanFetch = (node: WorkflowAstNode, insideStepDo: boolean) => {
		const inside = insideStepDo || isStepDoCall(node);
		if (
			node.type === "CallExpression" &&
			ambientGlobalCallName(node) === "fetch"
		) {
			hasFetch = true;
			if (!inside) hasFetchOutsideStep = true;
		}
		for (const child of childAstNodes(node)) scanFetch(child, inside);
	};
	for (const stmt of body) scanFetch(stmt, false);
	if (hasFetch && !capabilities.network) {
		errors.push({
			code: "WORKFLOW_NETWORK_WITHOUT_CAPABILITY",
			message:
				"Direct `fetch()` requires `capabilities.network: true` in SKILL.md and must run inside `step.do(...)`.",
			path,
		});
	}
	if (hasFetchOutsideStep) {
		errors.push({
			code: "WORKFLOW_NETWORK_OUTSIDE_STEP",
			message:
				"Direct `fetch()` must be lexically contained in `step.do(...)` so retries and replay stay durable. Fetching from top-level run code or an unprovable helper is rejected.",
			path,
		});
	}

	return errors;
}

/**
 * A leading block comment must close only at the end of a line. A close marker
 * followed by more text on the same line (a cron step like `*` + `/5`) ended
 * the comment early.
 */
export function detectPrematureHeaderClose(source: string): string | null {
	const trimmed = source.trimStart();
	if (!/^\/\*\s*tedix\b/.test(trimmed)) return null;
	const close = trimmed.indexOf("*/", 2);
	if (close === -1) return null;
	const lineEnd = trimmed.indexOf("\n", close);
	const rest = trimmed.slice(close + 2, lineEnd === -1 ? undefined : lineEnd);
	if (rest.trim().length === 0) return null;
	return "The leading workflow header comment closes early: a `*/` (usually a cron step such as `*/5`) is followed by more text on the same line, so the rest is parsed as code (SyntaxError at run time). Write the cron as an explicit list (`0,5,10,...`) or a range with a step (`0-59/5`), or drop the header and declare capabilities in SKILL.md frontmatter, which is the manifest of record for recorded skills.";
}
