import type { OsOutputContent } from "@tedix/api-contract/schemas/os-workspaces";

export type DocumentContent = Extract<OsOutputContent, { kind: "document" }>;
export type SheetContent = Extract<OsOutputContent, { kind: "sheet" }>;
export type PresentationContent = Extract<
	OsOutputContent,
	{ kind: "presentation" }
>;

/** Document block indent: pixels per level (as the browser's indent command) and the deepest level. */
export const INDENT_STEP_PX = 40;
export const MAX_INDENT = 8;

export function safeImageSource(source: unknown): string | undefined {
	if (typeof source !== "string") return undefined;
	return /^(https:\/\/|data:image\/(?:png|jpeg|gif|webp|svg\+xml);)/i.test(
		source,
	)
		? source
		: undefined;
}

export function createOutputNodeId(prefix: string): string {
	return `${prefix}-${crypto.randomUUID()}`;
}
