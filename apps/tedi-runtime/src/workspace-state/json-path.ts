// Derived from the MIT-licensed state API in Cloudflare Shell 0.4.3.
// Copyright (c) 2025 Cloudflare, Inc. See LICENSE in this directory.
import type {
	StateJsonUpdateOperation,
	StateJsonUpdateResult,
} from "./backend";
import { diffContent } from "./text-diff";

type PathToken = string | number;

export function queryJsonValue(value: unknown, query: string): unknown {
	const tokens = parseJsonPath(query);
	let current = value;
	for (const token of tokens) {
		if (typeof token === "number") {
			if (!Array.isArray(current)) {
				throw new Error(`JSON query expected array access at [${token}]`);
			}
			current = current[token];
		} else {
			if (current === null || typeof current !== "object") {
				throw new Error(`JSON query expected object access at "${token}"`);
			}
			current = (current as Record<string, unknown>)[token];
		}
	}
	return current;
}

export function updateJsonValue(
	input: unknown,
	operations: StateJsonUpdateOperation[],
	filePath: string,
): StateJsonUpdateResult {
	const clone = structuredClone(input) as unknown;
	for (const operation of operations) {
		const tokens = parseJsonPath(operation.path);
		if (operation.op === "set") {
			setJsonPathValue(clone, tokens, operation.value);
		} else {
			deleteJsonPathValue(clone, tokens);
		}
	}

	const content = JSON.stringify(clone, null, 2) + "\n";
	return {
		value: clone,
		content,
		diff:
			JSON.stringify(input) === JSON.stringify(clone)
				? ""
				: diffContent(
						JSON.stringify(input, null, 2) + "\n",
						content,
						filePath,
						filePath,
					),
		operationsApplied: operations.length,
	};
}

const MAX_JSON_PATH_INDEX = 100_000;

function parseJsonPath(query: string): PathToken[] {
	const trimmed = query.trim();
	if (!trimmed || trimmed === ".") {
		return [];
	}
	let cursor = trimmed.startsWith(".") ? trimmed.slice(1) : trimmed;
	const tokens: PathToken[] = [];
	while (cursor.length > 0) {
		if (cursor[0] === "[") {
			const close = cursor.indexOf("]");
			if (close === -1) {
				throw new Error(`Invalid JSON path: ${query}`);
			}
			const indexText = cursor.slice(1, close);
			const index = Number(indexText);
			if (!/^\d+$/.test(indexText) || index > MAX_JSON_PATH_INDEX) {
				throw new Error(`Invalid JSON path: ${query}`);
			}
			tokens.push(index);
			cursor = cursor.slice(close + 1);
			if (cursor.startsWith(".")) cursor = cursor.slice(1);
			continue;
		}
		const dot = cursor.search(/[.[\]]/);
		if (dot === -1) {
			tokens.push(cursor);
			break;
		}
		tokens.push(cursor.slice(0, dot));
		cursor = cursor.slice(dot);
		if (cursor.startsWith(".")) cursor = cursor.slice(1);
	}
	if (
		tokens.some(
			(token) =>
				token === "__proto__" ||
				token === "constructor" ||
				token === "prototype",
		)
	) {
		throw new Error(`JSON path contains a reserved property: ${query}`);
	}
	return tokens.filter((token) => token !== "");
}

function setJsonPathValue(
	root: unknown,
	tokens: PathToken[],
	value: unknown,
): void {
	if (tokens.length === 0) {
		throw new Error("JSON update path must not be empty");
	}
	let current = root as Record<string, unknown> | unknown[];
	for (let index = 0; index < tokens.length - 1; index++) {
		const token = tokens[index]!;
		const nextToken = tokens[index + 1];
		if (typeof token === "number") {
			if (!Array.isArray(current)) {
				throw new Error(`JSON update expected array at [${token}]`);
			}
			if (current[token] === undefined) {
				current[token] = typeof nextToken === "number" ? [] : {};
			}
			current = current[token] as Record<string, unknown> | unknown[];
		} else {
			if (
				current === null ||
				typeof current !== "object" ||
				Array.isArray(current)
			) {
				throw new Error(`JSON update expected object at "${token}"`);
			}
			if ((current as Record<string, unknown>)[token] === undefined) {
				(current as Record<string, unknown>)[token] =
					typeof nextToken === "number" ? [] : {};
			}
			current = (current as Record<string, unknown>)[token] as
				| Record<string, unknown>
				| unknown[];
		}
	}
	const finalToken = tokens[tokens.length - 1]!;
	if (typeof finalToken === "number") {
		if (!Array.isArray(current)) {
			throw new Error(`JSON update expected array at [${finalToken}]`);
		}
		current[finalToken] = value;
	} else {
		if (current === null || typeof current !== "object") {
			throw new Error(`JSON update expected object at "${finalToken}"`);
		}
		(current as Record<string, unknown>)[finalToken] = value;
	}
}

function deleteJsonPathValue(root: unknown, tokens: PathToken[]): void {
	if (tokens.length === 0) {
		throw new Error("JSON delete path must not be empty");
	}
	let current = root as Record<string, unknown> | unknown[];
	for (let index = 0; index < tokens.length - 1; index++) {
		const token = tokens[index]!;
		const next =
			typeof token === "number"
				? (current as unknown[])[token]
				: (current as Record<string, unknown>)[token];
		current = next as Record<string, unknown> | unknown[];
		if (current === undefined) {
			return;
		}
	}
	const finalToken = tokens[tokens.length - 1]!;
	if (typeof finalToken === "number") {
		if (Array.isArray(current) && finalToken < current.length) {
			current.splice(finalToken, 1);
		}
	} else if (current && typeof current === "object") {
		delete (current as Record<string, unknown>)[finalToken];
	}
}
