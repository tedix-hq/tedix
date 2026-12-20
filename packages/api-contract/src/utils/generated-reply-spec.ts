import { autoFixSpec, type Spec, validateSpec } from "@json-render/core";
import * as z from "zod";
import {
	LAYOUT_CATALOG_ACTIONS,
	LAYOUT_CATALOG_COMPONENTS,
} from "../generated/layout-catalog-prompt";

const record = z.record(z.string(), z.unknown());
const references = z.array(z.string());
const element = z.looseObject({
	type: z.enum(LAYOUT_CATALOG_COMPONENTS),
	props: record,
	children: references.optional(),
	slots: z.record(z.string(), references).optional(),
	repeat: z
		.looseObject({
			statePath: z.union([z.string(), z.object({ $item: z.string() })]),
		})
		.optional(),
});
const layout = z.looseObject({
	root: z.string().min(1),
	elements: z.record(z.string(), element),
	state: record.optional(),
});
// The exported catalog lists custom actions; json-render handles these itself.
export const GENERATED_REPLY_ACTIONS = [
	...LAYOUT_CATALOG_ACTIONS,
	"setState",
	"pushState",
	"removeState",
	"validateForm",
	"push",
	"pop",
] as const;
const actions = new Set<string>(GENERATED_REPLY_ACTIONS);

function catalogIssues(spec: z.infer<typeof layout>): string[] {
	const checked = new Map<string, number>();
	const visiting = new Set<string>();
	function visit(key: string): number {
		const cached = checked.get(key);
		if (cached !== undefined) return cached;
		if (!Object.hasOwn(spec.elements, key))
			throw new Error(`Unknown layout element "${key}".`);
		if (visiting.has(key))
			throw new Error(`Layout contains a cycle at "${key}".`);
		if (visiting.size >= 64) throw new Error("Layout exceeds 64 levels.");
		visiting.add(key);
		const node = spec.elements[key]!;
		const children = [
			...(node.children ?? []),
			...Object.values(node.slots ?? {}).flat(),
		];
		let height = 1;
		for (const child of children) height = Math.max(height, 1 + visit(child));
		if (height > 64) throw new Error("Layout exceeds 64 levels.");
		visiting.delete(key);
		checked.set(key, height);
		return height;
	}

	try {
		if (!Object.hasOwn(spec.elements, spec.root))
			return [`Root element "${spec.root}" not found in elements map.`];
		visit(spec.root);
		for (const [key, node] of Object.entries(spec.elements)) {
			visit(key);
			for (const field of ["on", "watch"] as const) {
				if (node[field] === undefined) continue;
				const bindings = record.safeParse(node[field]);
				if (!bindings.success) return [`${key}.${field} must be an object.`];
				for (const binding of Object.values(bindings.data)) {
					for (const action of [binding].flat()) {
						const name = record.safeParse(action).data?.action;
						if (typeof name !== "string" || !actions.has(name))
							return [`${key}.${field} contains an unknown catalog action.`];
					}
				}
			}
		}
	} catch (error) {
		return [String(error instanceof Error ? error.message : error)];
	}
	return [];
}

/** Validate new generated replies. Published and historical widgets retain their existing reader. */
export function normalizeGeneratedReplySpec(
	input: unknown,
	data?: Record<string, unknown>,
): { valid: boolean; issues: string[]; layoutSpec?: Record<string, unknown> } {
	const parsed = layout.safeParse(input);
	if (!parsed.success) {
		return {
			valid: false,
			issues: parsed.error.issues
				.slice(0, 8)
				.map(
					({ path, message }) =>
						`${["layoutSpec", ...path].join(".")}: ${message}`,
				),
		};
	}

	const spec = parsed.data;
	const coreSpec = spec as unknown as Spec;
	// Preserve existing generated replies' repair for dangling child and slot keys.
	const { spec: repaired } = autoFixSpec(coreSpec);
	const normalized = layout.safeParse({
		...spec,
		elements: repaired.elements,
	});
	if (!normalized.success)
		return {
			valid: false,
			issues: ["Invalid element fields after layout repair."],
		};
	const issues = catalogIssues(normalized.data);
	if (issues.length) return { valid: false, issues };

	// Runtime data overrides spec state in the renderer. Do not copy data into
	// the emitted spec; the host already carries it in the result.
	const validation = validateSpec({
		...repaired,
		state: data === undefined ? repaired.state : { ...repaired.state, ...data },
	});
	return validation.valid
		? { valid: true, issues: [], layoutSpec: normalized.data }
		: {
				valid: false,
				issues: validation.issues.slice(0, 8).map(({ message }) => message),
			};
}
