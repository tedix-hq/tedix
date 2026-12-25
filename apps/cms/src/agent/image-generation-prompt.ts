import type { CmsDatabase } from "@tedix/db/queries/cms-control-plane/client";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import type { ImageGenerationWorkflowParams } from "./image-generation-types";
import { getCmsAppMetadata } from "./storage";

type TenantImageDefaults = {
	model?: string;
	style?: string;
	brandContext?: string;
	constraints?: string[];
	avoid?: string[];
	allowPeople?: boolean;
	aspectRatio?: string;
};

const DEFAULT_ASPECT_RATIO = "16:9";
// Preserve the supported editorial aspect ratio presets sent to the gateway.
const SUPPORTED_ASPECT_RATIOS = [
	"21:9",
	"16:9",
	"4:3",
	"3:2",
	"1:1",
	"9:16",
	"3:4",
	"2:3",
	"5:4",
	"4:5",
] as const;
const DEFAULT_AVOID = [
	"readable text",
	"logos",
	"watermarks",
	"brand names",
	"distorted anatomy",
	"stretched faces",
	"extra fingers",
];

function parseJsonRecord(raw: unknown): Record<string, unknown> {
	if (typeof raw !== "string") return asRecord(raw) ?? {};
	try {
		return asRecord(JSON.parse(raw)) ?? {};
	} catch {
		return {};
	}
}

function stringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const items = value.filter(
		(item): item is string =>
			typeof item === "string" && item.trim().length > 0,
	);
	return items.length > 0 ? items : undefined;
}

export async function loadTenantDefaults(
	db: CmsDatabase,
	orgSlug: string,
): Promise<TenantImageDefaults> {
	const metadata = parseJsonRecord(await getCmsAppMetadata(db, orgSlug));
	const branding = asRecord(metadata.branding) ?? {};
	const blogConfig = asRecord(metadata.blogConfig) ?? {};
	const candidates = [
		asRecord(metadata.imageGeneration),
		asRecord(blogConfig.imageGeneration),
		asRecord(branding.imageGeneration),
	];
	const merged = Object.assign({}, ...candidates);

	const colors = asRecord(branding.colors) ?? {};
	const fonts = asRecord(branding.fonts) ?? {};
	const brandParts = [
		typeof branding.homepageUrl === "string"
			? `official homepage ${branding.homepageUrl}`
			: undefined,
		Object.keys(colors).length > 0
			? `brand colors ${Object.values(colors).slice(0, 6).join(", ")}`
			: undefined,
		Object.keys(fonts).length > 0
			? `brand fonts ${Object.values(fonts).slice(0, 3).join(", ")}`
			: undefined,
	].filter(Boolean);

	return {
		model: typeof merged.model === "string" ? merged.model : undefined,
		style: typeof merged.style === "string" ? merged.style : undefined,
		brandContext:
			typeof merged.brandContext === "string"
				? merged.brandContext
				: brandParts.join("; ") || undefined,
		constraints: stringArray(merged.constraints),
		avoid: stringArray(merged.avoid),
		allowPeople:
			typeof merged.allowPeople === "boolean" ? merged.allowPeople : undefined,
		aspectRatio:
			typeof merged.aspectRatio === "string" ? merged.aspectRatio : undefined,
	};
}

function resolveAspectRatio(
	params: ImageGenerationWorkflowParams,
	defaults: TenantImageDefaults,
): string {
	if (params.aspectRatio) return params.aspectRatio;
	if (params.width && params.height) return `${params.width}:${params.height}`;
	return defaults.aspectRatio ?? DEFAULT_ASPECT_RATIO;
}

function parseRatio(input: string): number | undefined {
	const wxh = input
		.trim()
		.match(/^(\d+(?:\.\d+)?)\s*[x×:]\s*(\d+(?:\.\d+)?)$/i);
	if (!wxh) return undefined;
	const w = Number(wxh[1]);
	const h = Number(wxh[2]);
	return w > 0 && h > 0 ? w / h : undefined;
}

// Maps a free-form ratio/dimension string to the nearest Gemini-supported
// preset so the API param is always one it actually recognizes.
function nearestSupportedAspectRatio(input: string): string {
	const ratio = parseRatio(input);
	if (ratio === undefined) return DEFAULT_ASPECT_RATIO;
	let best: (typeof SUPPORTED_ASPECT_RATIOS)[number] = DEFAULT_ASPECT_RATIO;
	let bestDiff = Number.POSITIVE_INFINITY;
	for (const candidate of SUPPORTED_ASPECT_RATIOS) {
		const [w = 0, h = 1] = candidate.split(":").map(Number);
		const diff = Math.abs(w / h - ratio);
		if (diff < bestDiff) {
			bestDiff = diff;
			best = candidate;
		}
	}
	return best;
}

export function prepareImagePrompt(
	params: ImageGenerationWorkflowParams,
	defaults: TenantImageDefaults,
) {
	const subject = [params.prompt, params.title, params.description]
		.filter(
			(value): value is string =>
				typeof value === "string" && value.trim().length > 0,
		)
		.join("\n\n");
	if (!subject) {
		throw new Error(
			"At least one of prompt, title, or description is required",
		);
	}

	const role = params.role ?? "featured editorial article image";
	const aspectRatio = resolveAspectRatio(params, defaults);
	const style =
		params.style ?? defaults.style ?? "premium editorial photography";
	const brandContext = params.brandContext ?? defaults.brandContext;
	const constraints = [
		...(defaults.constraints ?? []),
		...(params.constraints ?? []),
	];
	const avoid = [
		...DEFAULT_AVOID,
		...(defaults.avoid ?? []),
		...(params.avoid ?? []),
	];
	const allowPeople = params.allowPeople ?? defaults.allowPeople ?? false;
	if (!allowPeople) {
		avoid.push("people", "faces", "hands as the main subject");
	}
	if (params.seed !== undefined) {
		constraints.push(`use stable visual seed ${params.seed}`);
	}

	const prompt = [
		`Create a ${role}.`,
		`Subject: ${subject}`,
		`Style: ${style}.`,
		`Aspect ratio: ${aspectRatio}.`,
		params.width && params.height
			? `Preferred output dimensions: ${params.width}x${params.height}.`
			: undefined,
		params.locale ? `Locale and market context: ${params.locale}.` : undefined,
		brandContext ? `Brand context: ${brandContext}.` : undefined,
		constraints.length > 0
			? `Required constraints: ${constraints.join("; ")}.`
			: undefined,
		`Avoid: ${Array.from(new Set(avoid)).join("; ")}.`,
		"No text overlay. No watermark. Natural proportions. Professional, trustworthy composition.",
	]
		.filter(Boolean)
		.join("\n");
	return {
		prompt,
		model: params.model ?? defaults.model,
		apiAspectRatio: nearestSupportedAspectRatio(aspectRatio),
	};
}
