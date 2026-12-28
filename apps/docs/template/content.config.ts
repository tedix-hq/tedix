import { defineCollection } from "astro:content";
import {
	docsCollection,
	partialsCollection,
	titleFromFile,
} from "@cloudflare/nimbus-docs/content";
import { z } from "astro/zod";
import path from "node:path";

// Nimbus titles an untitled page from its first heading only for git sources.
// Do the same for our local pages, so one of them cannot fail the whole site.
// The build reads the warning to name the page.
function withHeadingTitles<
	T extends Pick<ReturnType<typeof docsCollection>, "loader">,
>(collection: T): T {
	const { loader } = collection;
	if (typeof loader === "function") return collection;
	return {
		...collection,
		loader: {
			...loader,
			load: (context) =>
				loader.load({
					...context,
					parseData: (props) => {
						if (props.data.title != null) return context.parseData(props);
						const page = path.relative(
							"src/content/docs",
							props.filePath ?? "",
						);
						context.logger.warn(
							`docs-title-from-heading ${JSON.stringify(page)}`,
						);
						return context.parseData({
							...props,
							data: {
								...props.data,
								title: titleFromFile(props.filePath, props.id),
							},
						});
					},
				}),
		},
	};
}

const docs = withHeadingTitles(
	docsCollection({
		schemaFields: {
			audience: z.literal("human").optional(),
			topic: z.string().trim().min(1).optional(),
			resource_type: z
				.enum([
					"guide",
					"tutorial",
					"reference",
					"troubleshooting",
					"learning-path",
					"video",
					"release-note",
				])
				.optional(),
			summary: z.string().optional(),
			read_when: z.array(z.string()).optional(),
			visibility: z.literal("public").optional(),
			status: z
				.enum(["proposed", "accepted", "active", "superseded", "investigation"])
				.optional(),
			date: z.union([z.iso.date(), z.date()]).optional(),
			superseded_by: z.string().trim().min(1).optional(),
		},
	}),
);

export const collections = {
	docs: defineCollection(docs),
	partials: defineCollection(partialsCollection()),
};
