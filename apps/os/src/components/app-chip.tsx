import type { ReactNode } from "react";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import type { ChipTone } from "@/components/apps-page-model";

/**
 * Governance-chip tones as tinted Kumo Badge variants — intent stays in the
 * tint, not solid brand color, per the design brief's accent discipline.
 */
const CHIP_VARIANTS: Record<ChipTone, BadgeVariant> = {
	neutral: "outline",
	active: "info",
	blocked: "error",
	done: "success",
	warn: "warning",
};

export function AppChip({
	tone,
	children,
}: {
	tone: ChipTone;
	children: ReactNode;
}) {
	// Sentence-case is applied by callers (string labels run through
	// sentenceCase) — no CSS `capitalize`, which title-cases every word.
	return (
		<Badge variant={CHIP_VARIANTS[tone]} data-tone={tone}>
			{children}
		</Badge>
	);
}
