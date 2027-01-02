/**
 * One-time: tell whether two document bodies are the same, without passing the
 * text around. Both are read through the document's structure; a body it cannot
 * hold completely has no hash and counts as not comparable. Remove with the
 * clean-up of old live copies.
 */
import { documentSchema } from "./schema";

interface Node {
	type?: unknown;
	text?: unknown;
	attrs?: Record<string, unknown>;
	marks?: { type: string; attrs?: Record<string, unknown> }[];
	content?: Node[];
}

const stable = (value: unknown): string =>
	JSON.stringify(value, (_key, part: unknown) =>
		part && typeof part === "object" && !Array.isArray(part)
			? Object.fromEntries(
					Object.entries(part).sort(([a], [b]) => (a < b ? -1 : 1)),
				)
			: part,
	);

const attrsKept = (
	from: Record<string, unknown> | undefined,
	to: Record<string, unknown> | undefined,
) =>
	Object.entries(from ?? {}).every(
		([name, value]) => value === null || stable(value) === stable(to?.[name]),
	);

/** Whether reading the body lost nothing it said. */
function kept(from: Node, to: Node): boolean {
	const marks = to.marks ?? [];
	const children = from.content ?? [];
	return (
		from.type === to.type &&
		from.text === to.text &&
		attrsKept(from.attrs, to.attrs) &&
		(from.marks ?? []).length === marks.length &&
		(from.marks ?? []).every((mark) =>
			marks.some(
				(other) =>
					other.type === mark.type && attrsKept(mark.attrs, other.attrs),
			),
		) &&
		children.length === (to.content ?? []).length &&
		children.every((child, at) => kept(child, to.content![at]!))
	);
}

export async function documentHash(nodes: unknown): Promise<string | null> {
	if (!Array.isArray(nodes)) return null;
	const body = {
		type: "doc",
		content: nodes.length ? nodes : [{ type: "paragraph" }],
	};
	let read: Node;
	try {
		const node = documentSchema().nodeFromJSON(body);
		node.check();
		read = node.toJSON() as Node;
	} catch {
		return null;
	}
	if (!kept(body as Node, read)) return null;
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(stable(read)),
	);
	return [...new Uint8Array(digest)]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}
