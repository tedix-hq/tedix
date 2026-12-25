import { useContext, useDeferredValue, useId, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/kumo/button";
import { PageSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { DecisionRailContext, RAIL_SECTIONS } from "./decision-rail-context";

export function DecisionContextSection({
	title,
	children,
	trigger = false,
	sectionId,
}: {
	title: ReactNode;
	children: ReactNode;
	/** Show a button beside the content that opens this section in the panel. */
	trigger?: boolean;
	sectionId?: string;
}) {
	const rail = useContext(DecisionRailContext);
	const generatedId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
	const id =
		sectionId ??
		(title === "Feedback"
			? "feedback"
			: title === "Activity preferences"
				? "seen"
				: generatedId);
	const slot = RAIL_SECTIONS.some((section) => section === id) ? id : "details";
	const painted = useDeferredValue(true, false);
	if (!rail)
		return (
			<section>
				<Text as="h3" role="section" weight="semibold" tone="strong">
					{title}
				</Text>
				{children}
			</section>
		);
	// A closed rail fills in a new card's sections after the card is on screen.
	const show = rail.open || painted;
	const expanded = rail.open && rail.activeSection === id;
	return (
		<>
			{trigger && (
				<Button
					variant="ghost"
					aria-expanded={expanded}
					aria-controls={expanded ? `${rail.railId}-${id}` : undefined}
					onClick={() => (expanded ? rail.toggle() : rail.openSection(id))}
				>
					{title}
				</Button>
			)}
			{rail.target &&
				show &&
				createPortal(
					<PageSection
						id={`${rail.railId}-${id}`}
						data-context-section={id}
						hidden={
							rail.surface === "deck" &&
							slot === "details" &&
							rail.activeSection !== "details" &&
							rail.activeSection !== id
						}
						className="fd-context-section"
						onPointerDown={(event) => event.stopPropagation()}
						onPointerMove={(event) => event.stopPropagation()}
						onPointerUp={(event) => event.stopPropagation()}
						onTouchStart={(event) => event.stopPropagation()}
						onTouchEnd={(event) => event.stopPropagation()}
						onKeyDown={(event) => {
							if (event.key.toLowerCase() !== "i" && event.key !== "Escape")
								event.stopPropagation();
						}}
					>
						<Text as="h3" role="section" weight="semibold" tone="strong">
							{title}
						</Text>
						{children}
					</PageSection>,
					rail.target.querySelector(`[data-rail-slot="${slot}"]`)!,
				)}
		</>
	);
}
