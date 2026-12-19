export interface ImageGenerationAttachTarget {
	collection: string;
	id: string;
	fieldName?: string;
	locale?: string;
	updateSeoOgImage?: boolean;
}

export interface ImageGenerationWorkflowParams {
	orgSlug: string;
	prompt?: string;
	title?: string;
	description?: string;
	role?: string;
	aspectRatio?: string;
	width?: number;
	height?: number;
	style?: string;
	brandContext?: string;
	constraints?: string[];
	avoid?: string[];
	allowPeople?: boolean;
	locale?: string;
	alt?: string;
	caption?: string;
	filename?: string;
	model?: string;
	seed?: number;
	attachTo?: ImageGenerationAttachTarget;
}

export interface ImageGenerationResult {
	model: string;
	prompt: string;
	mimeType: string;
	filename: string;
	width?: number;
	height?: number;
	media: Record<string, unknown>;
	mediaValue: Record<string, unknown>;
	attached?: {
		collection: string;
		id: string;
		fieldName: string;
		updateSeoOgImage: boolean;
	};
}
