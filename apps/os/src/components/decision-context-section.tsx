import { useContext, useDeferredValue, useId, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { PageSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { DecisionRailContext, RAIL_SECTIONS } from "./decision-rail-context";

export function DecisionContextSection({
	title,
	children,
	trigger = false,
	sectionId,
	defaultOpen = false,
}: {
	title: ReactNode;
	children: ReactNode;
	trigger?: boolean;
	sectionId?: string;
	defaultOpen?: boolean;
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
	const expanded = rail.open && rail.activeSection === id;
	// A closed rail fills in a new card's sections after the card is on screen.
	const show = rail.open || painted;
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
						{trigger && !defaultOpen ? (
							<Collapsible
								open={rail.activeSection === id}
								onOpenChange={(open) => rail.openSection(open ? id : undefined)}
							>
								<Text as="h3" role="section" weight="semibold" tone="strong">
									<CollapsibleDefaultTrigger>{title}</CollapsibleDefaultTrigger>
								</Text>
								<CollapsibleDefaultContent>
									{children}
								</CollapsibleDefaultContent>
							</Collapsible>
						) : (
							<>
								<Text as="h3" role="section" weight="semibold" tone="strong">
									{title}
								</Text>
								{children}
							</>
						)}
					</PageSection>,
					rail.target.querySelector(`[data-rail-slot="${slot}"]`)!,
				)}
		</>
	);
}
