import * as z from "zod";
import { alignmentSchema, richBadgeVariantSchema } from "./catalog-schemas";

export const Section = {
	props: z.object({
		title: z.string().nullable().describe("Section heading"),
		description: z.string().nullable().describe("Section description"),
		collapsible: z.boolean().nullable().describe("Allow collapsing"),
	}),
	// `children` is the default slot — json-render 0.20 warns when a spec
	// uses `slots.default`, so only genuinely named regions belong here.
	// `header` and `footer` let a spec put real components (badge rows,
	// action buttons, summaries) around the body instead of being limited
	// to the flat title/description strings above.
	slots: ["header", "footer"],
	description:
		"Content section with optional heading, description, and collapsible behavior. Use the `header` slot for controls or badges beside the heading and the `footer` slot for actions or summaries below the body; plain body content goes in children.",
};

export const Divider = {
	props: z.object({
		label: z.string().nullable().describe("Optional divider label"),
	}),
	description: "Horizontal divider/separator with optional label",
};

export const SectionHeader = {
	props: z.object({
		title: z.string().nullable().describe("Primary section title"),
		description: z
			.string()
			.nullable()
			.describe("Short supporting section copy"),
		eyebrow: z
			.string()
			.nullable()
			.describe("Small uppercase context label above the title"),
		meta: z
			.string()
			.nullable()
			.describe("Small secondary metadata such as date range or scope"),
		badge: z.string().nullable().describe("Optional status/count badge"),
		badgeVariant: richBadgeVariantSchema,
		actionLabel: z
			.string()
			.nullable()
			.describe("Optional compact header action label"),
		align: alignmentSchema,
		density: z
			.enum(["compact", "comfortable"])
			.nullable()
			.describe("Header spacing and type scale"),
		divider: z.boolean().nullable().describe("Render a subtle bottom divider"),
	}),
	description:
		"Compact section header with eyebrow, title, description, metadata, badge, and optional action. Use instead of hand-built Heading/Text/Badge stacks.",
};
