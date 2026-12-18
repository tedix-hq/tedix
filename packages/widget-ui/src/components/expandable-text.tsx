"use client";

import * as React from "react";
import { cn } from "../lib/utils";

export interface ExpandableTextProps {
	/**
	 * Text content to display. Supports HTML <br> tags for line breaks.
	 */
	children: string;

	/**
	 * Maximum number of lines to show when collapsed
	 * @default 3
	 */
	maxLines?: number;

	/**
	 * Label for expand button
	 * @default "Show more"
	 */
	expandLabel?: string;

	/**
	 * Label for collapse button
	 * @default "Show less"
	 */
	collapseLabel?: string;

	/**
	 * Additional CSS class name
	 */
	className?: string;

	/**
	 * Force expanded state (controlled component)
	 */
	expanded?: boolean;

	/**
	 * Callback when expanded state changes
	 */
	onExpandedChange?: (expanded: boolean) => void;
}

const toggleClassName =
	"inline border-0 bg-transparent p-0 font-medium text-foreground text-sm underline transition-opacity duration-200 hover:opacity-80 active:opacity-60";
const collapsedSuffix = "... ";

function measureTruncatedText(
	element: HTMLDivElement,
	text: string,
	maxLines: number,
	expandLabel: string,
): string | null {
	const parent = element.parentNode;
	if (!parent) return null;

	const styles = getComputedStyle(element);
	const maxHeight = parseFloat(styles.lineHeight) * maxLines;
	const probe = element.cloneNode(false) as HTMLDivElement;
	probe.style.position = "absolute";
	probe.style.visibility = "hidden";
	probe.style.width = styles.width;
	probe.textContent = text;
	parent.insertBefore(probe, element.nextSibling);

	try {
		const fits = () => parseFloat(getComputedStyle(probe).height) <= maxHeight;
		if (fits()) return null;

		// Include the actual button box and font in the line measurement.
		const prefix = document.createTextNode("");
		const button = document.createElement("button");
		button.type = "button";
		button.className = toggleClassName;
		button.textContent = expandLabel;
		probe.replaceChildren(prefix, button);

		let low = 0;
		let high = text.length;
		let bestFit = "";
		while (low <= high) {
			const mid = Math.floor((low + high) / 2);
			const candidate = text.slice(0, mid);
			prefix.data = candidate + collapsedSuffix;
			if (fits()) {
				bestFit = candidate;
				low = mid + 1;
			} else {
				high = mid - 1;
			}
		}
		return bestFit;
	} finally {
		probe.remove();
	}
}

/**
 * ExpandableText - Text component with line-clamp and expand/collapse functionality.
 * Automatically detects if text needs truncation using JavaScript measurement.
 * Responsive - recalculates on container resize.
 *
 * @example
 * ```tsx
 * <ExpandableText maxLines={3} expandLabel="Read more" collapseLabel="Read less">
 *   Long description text...
 * </ExpandableText>
 * ```
 *
 * @example
 * // With HTML line breaks
 * ```tsx
 * <ExpandableText maxLines={3}>
 *   First paragraph<br/><br/>Second paragraph with line breaks
 * </ExpandableText>
 * ```
 *
 * @example
 * // Controlled mode
 * ```tsx
 * const [isExpanded, setIsExpanded] = useState(false);
 * <ExpandableText
 *   expanded={isExpanded}
 *   onExpandedChange={setIsExpanded}
 * >
 *   Long text...
 * </ExpandableText>
 * ```
 */
function ExpandableText({
	children,
	maxLines = 3,
	expandLabel = "Show more",
	collapseLabel = "Show less",
	className,
	expanded: controlledExpanded,
	onExpandedChange,
}: ExpandableTextProps) {
	const [internalExpanded, setInternalExpanded] = React.useState(false);
	const [truncatedText, setTruncatedText] = React.useState<string | null>(null);
	const textRef = React.useRef<HTMLDivElement>(null);
	const text = children.replace(/<br\s*\/?>/gi, "\n");

	const isControlled = controlledExpanded !== undefined;
	const expanded = isControlled ? controlledExpanded : internalExpanded;

	// JavaScript-based truncation to insert button inline
	React.useEffect(() => {
		const element = textRef.current;
		if (!element || expanded) return;

		let frame: number;
		const scheduleMeasurement = () => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(() => {
				if (element.clientWidth > 0) {
					setTruncatedText(
						measureTruncatedText(element, text, maxLines, expandLabel),
					);
				}
			});
		};

		const resizeObserver = new ResizeObserver(scheduleMeasurement);
		resizeObserver.observe(element);
		scheduleMeasurement();

		return () => {
			resizeObserver.disconnect();
			cancelAnimationFrame(frame);
		};
	}, [text, maxLines, expanded, expandLabel]);

	const handleToggle = () => {
		if (isControlled) {
			onExpandedChange?.(!expanded);
		} else {
			setInternalExpanded(!expanded);
			onExpandedChange?.(!expanded);
		}
	};

	return (
		<div className={cn("relative", className)}>
			<div
				ref={textRef}
				className="m-0 whitespace-pre-wrap break-words text-foreground text-sm leading-relaxed"
			>
				{!expanded && truncatedText !== null ? (
					<>
						{truncatedText + collapsedSuffix}
						<button
							className={toggleClassName}
							onClick={handleToggle}
							type="button"
							aria-expanded={expanded}
						>
							{expandLabel}
						</button>
					</>
				) : (
					<>
						{text}
						{truncatedText !== null && expanded && (
							<>
								{" "}
								<button
									className={toggleClassName}
									onClick={handleToggle}
									type="button"
									aria-expanded={expanded}
								>
									{collapseLabel}
								</button>
							</>
						)}
					</>
				)}
			</div>
		</div>
	);
}

export { ExpandableText };
