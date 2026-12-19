import type {
	ToolAnnotations,
	ToolWriteCapability,
} from "@tedix/api-contract/schemas/tool-policy-metadata";

export type ToolNamespaceShape = {
	config?: Record<string, unknown> | null;
	toolId: string;
	toolTypeId?: string | null;
};

export type ToolAuthShape = ToolNamespaceShape & {
	annotations?: ToolAnnotations | null;
	meta?: Record<string, unknown> | null;
	/**
	 * The declared capability complements annotations. Upstream tools may
	 * have a declaration even when their server sends no annotations.
	 */
	writeCapability?: ToolWriteCapability | null;
	authRequired?: boolean;
	visibility?: string | null;
};
