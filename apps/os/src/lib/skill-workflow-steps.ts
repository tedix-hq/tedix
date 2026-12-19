import { purposeLabel } from "./skill-anatomy-labels";
import type {
	SkillAnatomyStep,
	SkillAnatomyStepKind,
} from "./skill-anatomy-step";
import {
	enclosing,
	lineOf,
	maskSource,
	matchParen,
	scopeBlocks,
	splitArgs,
} from "./skill-workflow-source";

const unescapeName = (raw: string) => raw.replace(/\\(['"\\`])/g, "$1");

/**
 * Classify the first argument of a step call. Literal strings give the
 * recorded step name; template literals render as a `…` pattern; anything
 * else is a computed name the run decides.
 */
function classifyName(raw: string): {
	name: string | null;
	/** Null when the code gives nothing readable to call the step. */
	label: string | null;
	dynamic: boolean;
} {
	const arg = raw.trim();
	const quoted = /^(['"])((?:\\.|(?!\1)[^\\])*)\1$/s.exec(arg);
	if (quoted)
		return {
			name: unescapeName(quoted[2]!),
			label: unescapeName(quoted[2]!),
			dynamic: false,
		};
	const template = /^`((?:\\.|[^`\\])*)`$/s.exec(arg);
	if (template) {
		const body = template[1]!;
		if (!body.includes("${")) {
			const name = unescapeName(body);
			return { name, label: name, dynamic: false };
		}
		const pattern = body
			.replace(/\$\{[^}]*\}/g, "…")
			.replace(/\\(['"\\`])/g, "$1");
		// A pattern needs at least one spelled-out word to be worth reading.
		return {
			name: null,
			label: /[A-Za-z0-9]/.test(pattern) ? pattern : null,
			dynamic: true,
		};
	}
	return { name: null, label: null, dynamic: true };
}

const stringProp = (raw: string, prop: string): string | null => {
	const match = new RegExp(
		`${prop}\\s*:\\s*(['"\`])((?:\\\\.|(?!\\1)[^\\\\])*)\\1`,
	).exec(raw);
	return match ? match[2]! : null;
};

const retryLimit = (raw: string): number | null => {
	const match = /retries\s*:\s*\{[^}]*\blimit\s*:\s*(\d+)/s.exec(raw);
	return match ? Number(match[1]) : null;
};

function stepKind(method: string): SkillAnatomyStepKind {
	switch (method) {
		case "do":
			return "action";
		case "sleep":
			return "sleep";
		case "sleepUntil":
			return "sleep_until";
		case "waitForEvent":
			return "wait";
		default:
			return "operation";
	}
}

const TOOL_CALL = /env\.MCP\.([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)/g;

function innerCalls(body: string): {
	toolCalls: string[];
	usesModel: boolean;
	usesNetwork: boolean;
} {
	const calls = new Set<string>();
	for (const match of body.matchAll(TOOL_CALL))
		calls.add(`${match[1]}.${match[2]}`);
	return {
		toolCalls: [...calls].sort(),
		usesModel: /\benv\.REASON\.|\brun_tedi_turn\b/.test(body),
		usesNetwork: /\bfetch\s*\(/.test(body),
	};
}

const STEP_CALL = /\bstep\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/g;
const PARALLEL_CALLER = /\bPromise\s*\.\s*(all|allSettled|race|any)\s*$/;

export function workflowSteps(
	source: string,
	sourcePath: string,
): { steps: SkillAnatomyStep[]; foundDynamic: boolean } {
	const masked = maskSource(source);
	const blocks = scopeBlocks(masked);
	const steps: SkillAnatomyStep[] = [];
	// Parallel detection: an open-paren stack; a `(` whose caller is
	// Promise.all/race/allSettled/any marks everything inside it.
	const parenStack: boolean[] = [];
	let foundDynamic = false;
	for (const match of masked.matchAll(STEP_CALL)) {
		const method = match[1]!;
		const open = match.index + match[0].length - 1;
		const close = matchParen(masked, open);
		if (close < 0) continue;
		// Rebuild the enclosing-paren state at this call-site cheaply.
		parenStack.length = 0;
		for (let i = 0; i < open; i++) {
			const c = masked[i];
			if (c === "(")
				parenStack.push(
					PARALLEL_CALLER.test(masked.slice(Math.max(0, i - 30), i)),
				);
			else if (c === ")") parenStack.pop();
		}
		const args = splitArgs(masked, open, close).map((span) => ({
			raw: source.slice(span.start, span.end),
			masked: masked.slice(span.start, span.end),
		}));
		if (args.length === 0) continue;
		const nameInfo = classifyName(args[0]!.raw);
		foundDynamic ||= nameInfo.dynamic;
		const scope = enclosing(blocks, match.index);
		// Positional reading of the documented signatures:
		//   step.do(name, [config], callback[, { rollback… }])
		//   step.sleep(name, duration) · step.sleepUntil(name, timestamp)
		//   step.waitForEvent(name, { type, timeout })
		let config: string | null = null;
		let hasRollback = false;
		let body = "";
		if (method === "do") {
			const rest = args.slice(1);
			const firstIsConfig =
				rest.length > 0 && rest[0]!.masked.trim().startsWith("{");
			config = firstIsConfig ? rest[0]!.raw : null;
			const rollback = firstIsConfig ? rest[2] : rest[1];
			hasRollback = Boolean(rollback && /\brollback\b/.test(rollback.raw));
			body = args.map((arg) => arg.raw).join("\n");
		} else {
			body = args
				.slice(1)
				.map((arg) => arg.raw)
				.join("\n");
		}
		const facts = {
			kind: stepKind(method),
			eventType:
				method === "waitForEvent"
					? stringProp(args[1]?.raw ?? "", "type")
					: null,
			sleepDuration:
				method === "sleep" && args[1]
					? (/^(['"])(.*?)\1$/s.exec(args[1].raw.trim())?.[2] ??
						args[1].raw.trim().slice(0, 40))
					: null,
			...innerCalls(body),
		};
		steps.push({
			id: `s${steps.length}`,
			label: nameInfo.label ?? purposeLabel(facts, steps.length),
			nameExpression:
				nameInfo.label === null
					? args[0]!.raw.trim().replace(/\s+/g, " ").slice(0, 80)
					: null,
			name: nameInfo.name,
			...facts,
			sourcePath,
			line: lineOf(source, match.index),
			dynamicName: nameInfo.dynamic,
			repeated: scope.loop,
			conditional: scope.branch,
			parallel: parenStack.some(Boolean),
			hasRollback,
			timeout: config
				? stringProp(config, "timeout")
				: method === "waitForEvent"
					? stringProp(args[1]?.raw ?? "", "timeout")
					: null,
			retryLimit: config ? retryLimit(config) : null,
			sensitiveOutput: config
				? /sensitive\s*:\s*['"]output['"]/.test(config)
				: false,
			detail: null,
		});
	}
	return { steps, foundDynamic };
}
