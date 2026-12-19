import type { AppBindings } from "../types";
import type { GenerateBlogPostArgs } from "./blog-generation-schema";

interface GeneratedFaqItem {
	question: string;
	answer: string;
}

interface GeneratedBlogPost {
	slug: string;
	title: string;
	content: string;
	metaDescription?: string;
	faq?: GeneratedFaqItem[];
}

export async function generateBlogPost(
	generateModel: AppBindings["API_SERVICE"]["generateCmsModel"],
	orgSlug: string,
	input: GenerateBlogPostArgs,
): Promise<GeneratedBlogPost> {
	const competitorBlock = input.competitorContent
		.map((c, i) => {
			const head = `### Competitor ${i + 1}: ${c.title ?? c.url}\nSource: ${c.url}\n`;
			return `${head}\n${c.markdown.slice(0, 8000)}`;
		})
		.join("\n\n---\n\n");

	const systemPrompt = [
		input.contentGenerationInstruction || "",
		"",
		"You are an expert technical writer producing long-form, GEO/AEO-optimized blog content.",
		"Output STRICT JSON matching this TypeScript shape (no markdown fences, no commentary):",
		'{ "slug": string, "title": string, "metaDescription": string, "content": string, "faq": Array<{ "question": string, "answer": string }> }',
		"",
		"`content` MUST be valid Markdown of approximately the requested word count.",
		"Use H2 (`## `) section headings only — NO H1 (the title is rendered separately).",
		"Open with a 2-3 sentence summary suitable for AI citation extraction.",
		"End the markdown with a `## FAQ` section containing the same question/answer pairs returned in `faq`.",
		"`faq` MUST contain 4-6 concise, user-search-style questions with direct 1-3 sentence answers.",
		"Cite sources inline where applicable.",
		"`slug` MUST be kebab-case, ASCII, max 80 chars.",
	].join("\n");

	const userPrompt = [
		`Focus keyword: ${input.keyword}`,
		`Target word count: ${input.wordCount}`,
		`Language: ${input.language}`,
		`Market: ${input.market}`,
		"",
		"Competitor reference content (for inspiration only - do not plagiarize):",
		competitorBlock || "(none provided)",
	].join("\n");

	const result = await generateModel({
		modality: "text",
		orgSlug,
		system: systemPrompt,
		prompt: userPrompt,
	});
	if (result.modality !== "text")
		throw new Error("CMS model returned an unexpected response");
	const text = result.text;

	const parsed = parseGeneratedJson(text);
	const title = parsed.title?.trim() || input.keyword;
	const slug = (parsed.slug?.trim() && slugify(parsed.slug)) || slugify(title);
	const content = parsed.content?.trim() ?? "";
	if (!content) throw new Error("Gemini returned empty `content` field");

	const faq: GeneratedFaqItem[] = Array.isArray(parsed.faq)
		? parsed.faq.flatMap((entry): GeneratedFaqItem[] => {
				const question = entry.question?.trim() ?? "";
				const answer = entry.answer?.trim() ?? "";
				return question && answer ? [{ question, answer }] : [];
			})
		: [];

	return {
		slug,
		title,
		content,
		metaDescription: parsed.metaDescription?.trim(),
		...(faq.length > 0 ? { faq } : {}),
	};
}

function parseGeneratedJson(text: string): {
	slug?: string;
	title?: string;
	content?: string;
	metaDescription?: string;
	faq?: Array<{ question?: string; answer?: string }>;
} {
	try {
		return JSON.parse(text);
	} catch {
		const cleaned = text
			.replace(/^```(?:json)?\s*/i, "")
			.replace(/```\s*$/i, "");
		return JSON.parse(cleaned);
	}
}

export function slugify(input: string): string {
	return input
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 80);
}
