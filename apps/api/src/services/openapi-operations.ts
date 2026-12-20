import {
	EMPTY_TOOL_INPUT_SCHEMA,
	type ToolInputJsonSchema,
	ToolInputJsonSchemaSchema,
} from "@tedix/api-contract/schemas/tools";
import { type ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	loosenExternalInputSchema,
	normalizeBinaryInputSchemas,
	normalizeOpenApiSchema,
} from "./openapi-schema-normalize";
import { derefSchema, type JsonObject } from "./openapi-schema-refs";

type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

const METHODS = new Set(["get", "post", "put", "patch", "delete"]);
const TEDIX_INJECTED_ARGUMENTS_EXTENSION = "x-tedix-injected-arguments";

export function normalizeToolId(value: string): string {
	return value
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
		.replace(/[^a-zA-Z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.toLowerCase()
		.slice(0, 128);
}

export function pathToToolName(method: string, path: string): string {
	const cleanPath = path
		.replace(/[{}]/g, "")
		.replace(/[^a-zA-Z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.toLowerCase();
	const base = `${method.toLowerCase()}_${cleanPath || "root"}`;
	return normalizeToolId(base);
}

export function toEndpoint(path: string): string {
	return path.replace(/^\//, "").replace(/\{([a-zA-Z_]\w*)\}/g, ":$1");
}

export function endpointKey(method: string, endpoint: string): string {
	return `${method.toUpperCase()} ${endpoint.replace(/^\/+/, "")}`;
}

function normalizePathPrefix(prefix: string): string {
	const trimmed = prefix.trim();
	if (!trimmed) return "/";
	return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function matchesPathPrefix(path: string, prefix: string): boolean {
	const normalized = normalizePathPrefix(prefix).replace(/\/+$/, "");
	if (!normalized || normalized === "/") return true;
	return path === normalized || path.startsWith(`${normalized}/`);
}

function stripPathPrefix(path: string, prefix: string): string {
	const normalized = normalizePathPrefix(prefix).replace(/\/+$/, "");
	if (!normalized || normalized === "/") return path;
	if (path === normalized) return "/";
	if (!path.startsWith(`${normalized}/`)) return path;
	const stripped = path.slice(normalized.length);
	return stripped.startsWith("/") ? stripped : `/${stripped}`;
}

function applyStripPathPrefixes(path: string, prefixes: string[]): string {
	const sortedPrefixes = [...prefixes].sort(
		(a, b) => normalizePathPrefix(b).length - normalizePathPrefix(a).length,
	);
	for (const prefix of sortedPrefixes) {
		if (matchesPathPrefix(path, prefix)) {
			return stripPathPrefix(path, prefix);
		}
	}
	return path;
}

function pathParameterNames(path: string): Set<string> {
	return new Set(
		[...path.matchAll(/\{([^{}]+)\}/g)].map((match) =>
			String(match[1]).toLowerCase(),
		),
	);
}

export function removedPathParameterNames(
	sourcePath: string,
	generatedPath: string,
) {
	const generated = pathParameterNames(generatedPath);
	return new Set(
		[...pathParameterNames(sourcePath)].filter((name) => !generated.has(name)),
	);
}

export function generatedOpenApiPath(
	path: string,
	stripPathPrefixes: string[],
	pathReplacements: Record<string, string> | undefined,
) {
	return (
		pathReplacements?.[path] ?? applyStripPathPrefixes(path, stripPathPrefixes)
	);
}

export function mergeOpenApiSpecs(specs: JsonObject[]): JsonObject {
	const [first, ...rest] = specs;
	if (!first) throw new Error("At least one OpenAPI spec is required");

	const merged: JsonObject = { ...first };
	for (const spec of rest) {
		const existingPaths = isRecord(merged.paths) ? merged.paths : {};
		const supplementalPaths = isRecord(spec.paths) ? spec.paths : {};
		merged.paths = {
			...existingPaths,
			...Object.fromEntries(
				Object.entries(supplementalPaths).map(([path, supplemental]) => {
					const existing = existingPaths[path];
					const pathItem =
						isRecord(existing) && isRecord(supplemental)
							? { ...existing, ...supplemental }
							: supplemental;
					return [path, pathItem];
				}),
			),
		};

		const existingComponents = isRecord(merged.components)
			? merged.components
			: {};
		const supplementalComponents = isRecord(spec.components)
			? spec.components
			: {};
		const componentSections = new Set([
			...Object.keys(existingComponents),
			...Object.keys(supplementalComponents),
		]);
		merged.components = Object.fromEntries(
			[...componentSections].map((section) => {
				const existing = existingComponents[section];
				const supplemental = supplementalComponents[section];
				return [
					section,
					isRecord(existing) || isRecord(supplemental)
						? {
								...(isRecord(existing) ? existing : {}),
								...(isRecord(supplemental) ? supplemental : {}),
							}
						: supplemental,
				];
			}),
		);
	}
	return merged;
}

export function operationRequiresAuth(
	spec: JsonObject,
	operation: JsonObject,
	defaultRequiresAuth = false,
): boolean {
	const operationDefinesSecurity = Object.hasOwn(operation, "security");
	const security = operationDefinesSecurity
		? operation.security
		: spec.security;
	if (!Array.isArray(security) || security.length === 0) {
		return operationDefinesSecurity ? false : defaultRequiresAuth;
	}

	const requirements = security.filter(isRecord);
	if (requirements.length === 0) return false;

	// OpenAPI treats an empty security requirement object as an authless
	// alternative. If any alternative is authless, the generated MCP tool should
	// remain public and skip provider-token injection.
	return requirements.every(
		(requirement) => Object.keys(requirement).length > 0,
	);
}

export function titleFromName(name: string): string {
	return name.replace(/_/g, " ").replace(/\b\w/g, (char) => char.toUpperCase());
}

export function operationDescription(operation: JsonObject): string | null {
	return (
		(typeof operation.description === "string" && operation.description) ||
		(typeof operation.summary === "string" && operation.summary) ||
		null
	);
}

function collectParameters(
	spec: JsonObject,
	pathItem: JsonObject,
	operation: JsonObject,
) {
	const rawParams = [
		...(Array.isArray(pathItem.parameters) ? pathItem.parameters : []),
		...(Array.isArray(operation.parameters) ? operation.parameters : []),
	];
	return rawParams
		.map((param) => derefSchema(spec, param))
		.filter(isRecord)
		.filter((param) => typeof param.name === "string");
}

export function parameterNamesByLocation(
	spec: JsonObject,
	pathItem: JsonObject,
	operation: JsonObject,
	location: "header" | "query",
	options: { omitParameterNames?: ReadonlySet<string> } = {},
): string[] {
	const omit = options.omitParameterNames ?? new Set<string>();
	return collectParameters(spec, pathItem, operation)
		.filter((param) => param.in === location)
		.map((param) => String(param.name))
		.filter((name) => !omit.has(name.toLowerCase()));
}

export function runtimeOnlyParameterNames(operation: JsonObject): string[] {
	const injectedArguments = operation[TEDIX_INJECTED_ARGUMENTS_EXTENSION];
	if (!isRecord(injectedArguments)) return [];
	return Object.keys(injectedArguments);
}

export function queryArrayFormats(
	spec: JsonObject,
	pathItem: JsonObject,
	operation: JsonObject,
): NonNullable<ToolConfig["queryArrayFormats"]> {
	const formats: NonNullable<ToolConfig["queryArrayFormats"]> = {};
	for (const param of collectParameters(spec, pathItem, operation)) {
		if (
			param.in !== "query" ||
			!isRecord(param.schema) ||
			param.schema.type !== "array"
		)
			continue;
		const name = String(param.name);
		// OpenAPI defaults query parameters to form + explode:true.
		if ((param.style ?? "form") === "form" && param.explode === false)
			formats[name] = "comma";
		else if (param.style === "spaceDelimited") formats[name] = "space";
		else if (param.style === "pipeDelimited") formats[name] = "pipe";
	}
	return formats;
}

const CREDENTIAL_HEADER_NAMES = new Set([
	"authorization",
	"api-key",
	"apikey",
	"x-api-key",
	"x-auth-token",
	"x-access-token",
	"x-nosana-api",
]);

function isCredentialLikeHeaderParameter(
	param: JsonObject,
	injectedHeaderName: string,
): boolean {
	if (param.in !== "header") return false;
	const name = String(param.name).toLowerCase();
	if (name === injectedHeaderName) return true;
	if (CREDENTIAL_HEADER_NAMES.has(name)) return true;

	const description =
		typeof param.description === "string"
			? param.description.toLowerCase()
			: "";
	return (
		description.includes("api key") ||
		description.includes("apikey") ||
		description.includes("authentication token") ||
		description.includes("authorization token") ||
		description.includes("bearer token") ||
		description.includes("wallet authentication") ||
		description.includes("wallet-signed message")
	);
}

export function providerManagedCredentialHeaderNames(
	spec: JsonObject,
	pathItem: JsonObject,
	operation: JsonObject,
	authHeader: string,
): ReadonlySet<string> {
	const injectedHeaderName = authHeader.toLowerCase();
	const omitted = new Set<string>([injectedHeaderName]);
	for (const param of collectParameters(spec, pathItem, operation)) {
		if (isCredentialLikeHeaderParameter(param, injectedHeaderName)) {
			omitted.add(String(param.name).toLowerCase());
		}
	}
	return omitted;
}

function normalizeRequestContentType(contentType: string): string {
	const lower = contentType.toLowerCase();
	if (lower === "form-data") return "multipart/form-data";
	if (lower.includes(";")) return lower.split(";")[0]!.trim();
	return lower;
}

export function isJsonContentType(
	contentType: string | null | undefined,
): boolean {
	if (!contentType) return false;
	const normalized = normalizeRequestContentType(contentType);
	return (
		normalized === "application/json" ||
		normalized.endsWith("+json") ||
		normalized.includes("/json")
	);
}

export function toolRequestContentType(
	contentType: string | null | undefined,
): ToolConfig["requestContentType"] | null {
	if (!contentType) return null;
	const normalized = normalizeRequestContentType(contentType);
	if (isJsonContentType(normalized)) {
		return normalized as ToolConfig["requestContentType"];
	}
	switch (normalized) {
		case "application/x-www-form-urlencoded":
		case "multipart/form-data":
		case "text/markdown":
		case "text/plain":
			return normalized;
		default:
			return null;
	}
}

function firstContentEntry(
	spec: JsonObject,
	content: unknown,
	preferredTypes: string[],
): { contentType: string; schema: unknown } | null {
	if (!isRecord(content)) return null;
	for (const type of preferredTypes) {
		const entry = content[type];
		if (isRecord(entry)) {
			return {
				contentType: normalizeRequestContentType(type),
				schema: derefSchema(spec, entry.schema),
			};
		}
	}
	const first = Object.entries(content).find(([, value]) => isRecord(value));
	if (!first) return null;
	return {
		contentType: normalizeRequestContentType(first[0]),
		schema: derefSchema(spec, (first[1] as JsonObject).schema),
	};
}

export function requestBodyInfo(
	spec: JsonObject,
	operation: JsonObject,
): { contentType: string; schema: unknown; required: boolean } | null {
	const requestBody = derefSchema(spec, operation.requestBody);
	if (!isRecord(requestBody)) return null;
	const entry = firstContentEntry(spec, requestBody.content, [
		"application/json",
		"text/markdown",
		"text/plain",
		"application/x-www-form-urlencoded",
		"multipart/form-data",
		"form-data",
	]);
	if (!entry) return null;
	return { ...entry, required: requestBody.required === true };
}

export function responseInfo(
	spec: JsonObject,
	operation: JsonObject,
): { contentType: string | null; schema: unknown } | null {
	const responses = operation.responses;
	if (!isRecord(responses)) return null;
	const statusKey =
		Object.keys(responses).find((key) => key.startsWith("2")) ?? "default";
	const response = derefSchema(spec, responses[statusKey]);
	if (!isRecord(response)) return null;
	const entry = firstContentEntry(spec, response.content, ["application/json"]);
	return entry ?? { contentType: null, schema: null };
}

export function inputSchemaForOperation(
	spec: JsonObject,
	pathItem: JsonObject,
	operation: JsonObject,
	options: { omitParameterNames?: ReadonlySet<string> } = {},
): ToolInputJsonSchema {
	const properties: JsonObject = {};
	const required = new Set<string>();
	const omitParameterNames = options.omitParameterNames ?? new Set<string>();

	for (const param of collectParameters(spec, pathItem, operation)) {
		const name = String(param.name);
		if (omitParameterNames.has(name.toLowerCase())) continue;
		properties[name] = loosenExternalInputSchema(
			normalizeOpenApiSchema(derefSchema(spec, param.schema)),
			{ stripBinaryFormat: true },
		) ?? {
			type: "string",
		};
		if (param.required === true || param.in === "path") required.add(name);
	}

	const bodyInfo = requestBodyInfo(spec, operation);
	const rawBodySchema = normalizeOpenApiSchema(bodyInfo?.schema);
	const contentType = toolRequestContentType(bodyInfo?.contentType);
	const bodySchema = loosenExternalInputSchema(
		contentType === "multipart/form-data"
			? normalizeBinaryInputSchemas(rawBodySchema)
			: rawBodySchema,
		{ stripBinaryFormat: contentType !== "multipart/form-data" },
	);
	const bodyRequired = bodyInfo?.required === true;
	if (isRecord(bodySchema) && isRecord(bodySchema.properties)) {
		Object.assign(properties, bodySchema.properties);
		for (const field of Array.isArray(bodySchema.required)
			? bodySchema.required
			: []) {
			if (typeof field === "string") required.add(field);
		}
	} else if (bodySchema) {
		properties.body = bodySchema;
		if (bodyRequired) required.add("body");
	}

	const injectedArguments = operation[TEDIX_INJECTED_ARGUMENTS_EXTENSION];
	if (injectedArguments !== undefined && !isRecord(injectedArguments)) {
		throw new Error(
			`${TEDIX_INJECTED_ARGUMENTS_EXTENSION} must be an object of JSON Schemas`,
		);
	}
	for (const [name, schema] of Object.entries(injectedArguments ?? {})) {
		if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name)) {
			throw new Error(
				`${TEDIX_INJECTED_ARGUMENTS_EXTENSION} contains invalid argument name ${name}`,
			);
		}
		if (Object.hasOwn(properties, name)) {
			throw new Error(
				`${TEDIX_INJECTED_ARGUMENTS_EXTENSION} collides with transport parameter ${name}`,
			);
		}
		properties[name] = loosenExternalInputSchema(
			normalizeOpenApiSchema(derefSchema(spec, schema)),
			{ stripBinaryFormat: true },
		) ?? { type: "string" };
	}

	if (Object.keys(properties).length === 0) return EMPTY_TOOL_INPUT_SCHEMA;
	const propertyNames = new Set(Object.keys(properties));
	const requiredFields = [...required].filter((field) =>
		propertyNames.has(field),
	);
	return ToolInputJsonSchemaSchema.parse({
		type: "object",
		properties,
		required: requiredFields,
		additionalProperties: false,
	});
}

export function operations(spec: JsonObject) {
	const paths = isRecord(spec.paths) ? spec.paths : {};
	const result: Array<{
		method: HttpMethod;
		path: string;
		pathItem: JsonObject;
		operation: JsonObject;
	}> = [];

	for (const [path, pathItem] of Object.entries(paths)) {
		if (!isRecord(pathItem)) continue;
		for (const [method, operation] of Object.entries(pathItem)) {
			if (!METHODS.has(method) || !isRecord(operation)) continue;
			result.push({
				method: method.toUpperCase() as HttpMethod,
				path,
				pathItem,
				operation,
			});
		}
	}
	return result;
}
