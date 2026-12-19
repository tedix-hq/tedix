import {
	type AstNode,
	childNodes,
	parseModule,
	stringValue,
} from "../../../scripts/oxc-ast.ts";

export const HOMEPAGE_POLICY_PLUGIN_ID = "tedix-homepage-policy";
export const TEMPLATE_SNAPSHOT = "apps/cms/src/template-snapshot.ts";

export type PluginDescriptor = {
	capabilities: string[];
	format?: string;
	id: string;
	settings: string[];
	storage: string[];
};

function isAstNode(value: unknown): value is AstNode {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { type?: unknown }).type === "string"
	);
}

/** A static property key, or `undefined` when the key is computed. */
function propertyNameText(property: AstNode): string | undefined {
	if (property.computed === true) return undefined;
	const name = property.key;
	if (!isAstNode(name)) return undefined;
	if (name.type === "Identifier") {
		return typeof name.name === "string" ? name.name : undefined;
	}
	if (name.type === "Literal") {
		if (typeof name.value === "string") return name.value;
		if (typeof name.value === "number") return String(name.value);
	}
	return undefined;
}

/** Properties that carry a value: neither a spread nor a method. */
function valueProperties(object: AstNode): AstNode[] {
	return ((object.properties ?? []) as unknown[]).filter(
		(property): property is AstNode =>
			isAstNode(property) &&
			property.type === "Property" &&
			property.method !== true,
	);
}

function readStringArray(node: unknown): string[] {
	if (!isAstNode(node) || node.type !== "ArrayExpression") return [];
	return ((node.elements ?? []) as unknown[]).flatMap((element) => {
		const value = stringValue(element);
		return value === undefined ? [] : [value];
	});
}

function propertyInitializer(
	object: AstNode,
	key: string,
): AstNode | undefined {
	for (const property of valueProperties(object)) {
		// A shorthand carries no initializer of its own.
		if (property.shorthand === true) continue;
		if (propertyNameText(property) !== key) continue;
		const value = property.value;
		if (isAstNode(value)) return value;
	}
	return undefined;
}

function storageKeys(object: AstNode): string[] {
	const storage = propertyInitializer(object, "storage");
	if (!storage || storage.type !== "ObjectExpression") return [];

	const collections = propertyInitializer(storage, "collections");
	if (collections && collections.type === "ObjectExpression") {
		return keysOf(collections);
	}
	return keysOf(storage);
}

/** The static keys an object literal declares, shorthand included. */
function keysOf(object: AstNode): string[] {
	return valueProperties(object).flatMap((property) => {
		const name = propertyNameText(property);
		return name ? [name] : [];
	});
}

function objectKeys(node: AstNode | undefined): string[] {
	if (!node || node.type !== "ObjectExpression") return [];
	return keysOf(node);
}

export function extractPluginDescriptors(
	path: string,
	source: string,
): Map<string, PluginDescriptor> {
	const descriptors = new Map<string, PluginDescriptor>();
	const file = parseModule(path, source);

	const visit = (node: AstNode, landingOnly = false) => {
		if (node.type === "ObjectExpression") {
			const id = stringValue(propertyInitializer(node, "id"));
			if (id) {
				if (id === HOMEPAGE_POLICY_PLUGIN_ID && !landingOnly) {
					throw new Error(`${path}: ${id} must be scoped to tedix-landing`);
				}
				if (
					((node.properties ?? []) as unknown[]).some(
						(property) =>
							isAstNode(property) && property.type === "SpreadElement",
					)
				) {
					throw new Error(`${path}: plugin descriptor ${id} contains a spread`);
				}
				descriptors.set(id, {
					id,
					format: stringValue(propertyInitializer(node, "format")),
					capabilities: readStringArray(
						propertyInitializer(node, "capabilities"),
					),
					settings: objectKeys(propertyInitializer(node, "settingsSchema")),
					storage: storageKeys(node),
				});
			}
		}
		const test = node.test;
		const isLandingCondition =
			node.type === "ConditionalExpression" &&
			isAstNode(test) &&
			test.type === "BinaryExpression" &&
			test.operator === "===" &&
			isAstNode(test.left) &&
			test.left.type === "Identifier" &&
			test.left.name === "cmsDatabaseName" &&
			stringValue(test.right) === "tedix-landing";
		for (const child of childNodes(node)) {
			visit(
				child,
				landingOnly || (isLandingCondition && child === node.consequent),
			);
		}
	};

	visit(file);
	return descriptors;
}

/** The literal behind `{ … }` or `Object.freeze({ … })`. */
function frozenObject(node: unknown): AstNode | undefined {
	if (!isAstNode(node)) return undefined;
	if (node.type === "ObjectExpression") return node;
	if (node.type === "CallExpression") {
		const firstArgument = (node.arguments as unknown[])[0];
		if (isAstNode(firstArgument) && firstArgument.type === "ObjectExpression") {
			return firstArgument;
		}
	}
	return undefined;
}

export function extractSnapshotFile(
	source: string,
	templateSlug: string,
	path: string,
): string {
	const file = parseModule(TEMPLATE_SNAPSHOT, source);
	let content: string | undefined;

	const visit = (node: AstNode) => {
		if (
			node.type === "Property" &&
			node.method !== true &&
			node.shorthand !== true &&
			propertyNameText(node) === templateSlug
		) {
			const template = frozenObject(node.value);
			const fileProperty = template
				? valueProperties(template).find(
						(property) =>
							property.shorthand !== true &&
							propertyNameText(property) === path,
					)
				: undefined;
			const value = stringValue(fileProperty?.value);
			if (value !== undefined) content = value;
		}
		if (!content) for (const child of childNodes(node)) visit(child);
	};

	visit(file);
	if (!content) {
		throw new Error(
			`${TEMPLATE_SNAPSHOT} does not embed ${templateSlug}:${path}`,
		);
	}
	return content;
}
