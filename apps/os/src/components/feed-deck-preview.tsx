import { FileTextIcon } from "@phosphor-icons/react";
import { useContext, type ReactNode } from "react";
import { DecisionRailContext } from "@/components/decision-rail-context";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogTitle,
	DialogTrigger,
} from "@/components/kumo/dialog";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { OS_COPY } from "@/shared/os-copy";
import "./feed-deck.css";

export function RichPreview({
	title,
	href,
	summary,
	image,
	imageAlt = "",
}: {
	title: string;
	href: string;
	summary?: string;
	image?: string;
	imageAlt?: string;
}) {
	const caption = (
		<span className="fd-preview-copy">
			<span className="fd-preview-title">{title}</span>
			{summary && <span className="fd-preview-summary">{summary}</span>}
		</span>
	);
	if (image)
		return (
			<div className="fd-preview fd-image-post">
				<Dialog>
					<DialogTrigger
						render={
							<Button
								type="button"
								variant="ghost"
								multiline
								className="w-full cursor-zoom-in !p-0"
								aria-label={`Enlarge ${title}`}
							/>
						}
					>
						<img
							src={image}
							alt={imageAlt}
							loading="lazy"
							className="fd-preview-image"
						/>
					</DialogTrigger>
					<DialogContent size="xl">
						<DialogTitle className="pe-10">{title}</DialogTitle>
						<img
							src={image}
							alt={imageAlt}
							className="mx-auto max-h-[70dvh] max-w-full object-contain"
						/>
					</DialogContent>
				</Dialog>
				<Link variant="plain" href={href}>
					{caption}
				</Link>
			</div>
		);
	return (
		<Link href={href} variant="plain" className="fd-preview">
			<span className="fd-preview-mark" aria-hidden="true">
				<FileTextIcon size={26} weight="light" />
			</span>
			{caption}
		</Link>
	);
}

export function DeckClosure({
	title = OS_COPY.feedDeckVisual.clear,
	summary,
	streak,
	onHistory,
}: {
	title?: ReactNode;
	summary?: ReactNode;
	streak?: ReactNode;
	onHistory?: () => void;
}) {
	const rail = useContext(DecisionRailContext);
	return (
		<section className="fd-closure" role="status">
			<div className="fd-closure-mark" aria-hidden="true">
				<svg width="24" height="24" viewBox="0 0 24 24" fill="none">
					<path
						d="m5 12 4 4L19 6"
						stroke="currentColor"
						strokeWidth="2"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
				</svg>
			</div>
			<Text as="h2" className="fd-closure-title">
				{title}
			</Text>
			<Text className="fd-closure-summary">
				{summary ?? OS_COPY.feedDeckVisual.nothingWaiting}
			</Text>
			{streak && (
				<Text role="label" tone="secondary" className="fd-streak">
					{streak}
				</Text>
			)}
			{rail || onHistory ? (
				<Link
					href="#decision-history"
					variant="plain"
					onClick={(event) => {
						event.preventDefault();
						if (onHistory) onHistory();
						else rail?.openSection("history");
					}}
				>
					{OS_COPY.feedDeckVisual.decisionHistory}
				</Link>
			) : (
				<Link href="/work?tab=done" variant="plain">
					{OS_COPY.feedDeckVisual.decisionHistory}
				</Link>
			)}
		</section>
	);
}
