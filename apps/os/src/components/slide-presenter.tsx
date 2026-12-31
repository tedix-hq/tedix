import { useShareCopy } from "@/components/guest-app-copy";
import "./output-views.css";
import {
	ArrowLeft,
	ArrowRight,
	ArrowsOut,
	Notepad,
	SquaresFour,
} from "@phosphor-icons/react";
import type { OsPresentationDeck } from "@tedix/api-contract/schemas/os-output-presentation";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Dialog, DialogStage } from "@/components/kumo/dialog";
import {
	PopoverContent,
	PopoverRoot,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/kumo/popover";
import {
	Progress,
	ProgressIndicator,
	ProgressTrack,
} from "@/components/kumo/progress";
import {
	ReadOnlyElement,
	SlideBackground,
} from "@/components/output-slide-element";
import {
	slideConnectorElements,
	slideDeckLogo,
} from "@tedix/api-contract/utils/presentation-style";
import { useSlideEntrance, useSlideSwipe } from "@/components/slide-motion";
import { bareKey } from "@/components/slide-navigation";
import {
	presentationKeyTarget,
	presentationNavigation,
	visibleSlideIndices,
} from "@/lib/presentation-navigation";

/**
 * Present mode, shared by the editor and the read view. Keys: the slide
 * navigation grammar, F to leave, and Escape in order — close the jump menu,
 * then clear the editor's element selection, then exit.
 */
export function SlidePresenter({
	deck,
	slideId,
	onNavigate,
	onExit,
	hideSpeakerNotes,
	hasSelection = false,
	onDeselect,
}: {
	deck: OsPresentationDeck;
	slideId: string;
	onNavigate: (slideId: string) => void;
	onExit: () => void;
	hideSpeakerNotes?: boolean;
	hasSelection?: boolean;
	onDeselect?: () => void;
}) {
	const { t } = useShareCopy();
	const [jumpOpen, setJumpOpen] = useState(false);
	const [notesOpen, setNotesOpen] = useState(false);
	const showNotes = !hideSpeakerNotes && notesOpen;
	const jumpTriggerRef = useRef<HTMLButtonElement>(null);
	const jumpFinalFocusRef = useRef(true);
	const index = Math.max(
		0,
		deck.slides.findIndex((slide) => slide.id === slideId),
	);
	const slide = deck.slides[index];
	const slideIndices = visibleSlideIndices(deck.slides);
	const navigation = presentationNavigation(slideIndices, index);
	const go = (target: number | undefined) => {
		if (target === undefined) return;
		const next = deck.slides[target];
		if (next) onNavigate(next.id);
	};
	const closeJumpOnEscape = () => {
		// Keep focus inside the dialog while the popover closes, so the dialog
		// does not try to recover focus from the document body.
		jumpTriggerRef.current?.focus();
		jumpFinalFocusRef.current = true;
		setJumpOpen(false);
	};
	const handleEscape = () => {
		if (jumpOpen) closeJumpOnEscape();
		else if (hasSelection) onDeselect?.();
		else onExit();
	};
	const handleKey = (event: KeyboardEvent | React.KeyboardEvent) => {
		if (bareKey(event) === "f") {
			event.preventDefault();
			onExit();
			return;
		}
		// A focused control keeps Space and Enter for itself.
		if (
			event.key === " " &&
			(event.target as HTMLElement | null)?.tagName === "BUTTON"
		)
			return;
		const target = presentationKeyTarget(event.key, navigation);
		if (target === undefined) return;
		event.preventDefault();
		go(target);
	};
	const handleKeyRef = useRef(handleKey);
	handleKeyRef.current = handleKey;
	const dialogRef = useRef<HTMLDivElement>(null);
	const canvasRef = useRef<HTMLDivElement>(null);
	useSlideEntrance(canvasRef, slide?.id, index);
	const swipe = useSlideSwipe(
		() => go(navigation.previous),
		() => go(navigation.next),
	);
	// Clicking the slide, or a jump-menu button that then unmounts, leaves
	// focus on the page body. Present mode is modal, so it still owns the keys.
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.defaultPrevented) return;
			if (dialogRef.current?.contains(event.target as Node)) return;
			handleKeyRef.current(event);
		};
		window.addEventListener("keydown", onKey);
		return () => {
			window.removeEventListener("keydown", onKey);
			if (document.fullscreenElement)
				void document.exitFullscreen?.().catch(() => {});
		};
	}, []);
	if (!slide) return null;
	return (
		<Dialog
			open
			onOpenChange={(_open, eventDetails) => {
				// The stage never closes itself: Escape steps back one level and Exit
				// is the only way out.
				eventDetails.cancel();
				if (eventDetails.reason === "escape-key") handleEscape();
			}}
		>
			<DialogStage
				ref={dialogRef}
				className="slides-present grid grid-rows-[minmax(0,1fr)_auto] gap-4 bg-(--tedix-presentation-stage) p-4 text-(--tedix-presentation-stage-text)"
				aria-label={t("share_presentation_mode")}
				data-show-notes={showNotes || undefined}
				onKeyDown={(event: React.KeyboardEvent) => {
					event.stopPropagation();
					handleKey(event);
				}}
			>
				<div className="absolute top-4 right-4 z-10 flex gap-2">
					{!hideSpeakerNotes && (
						<Button
							size="sm"
							variant="secondary"
							aria-pressed={showNotes}
							onClick={() => setNotesOpen((visible) => !visible)}
						>
							<Notepad size={14} /> {t("share_notes")}
						</Button>
					)}
					<Button
						size="sm"
						variant="secondary"
						onClick={() => {
							void document.documentElement
								.requestFullscreen?.()
								.catch(() => {});
						}}
					>
						<ArrowsOut size={14} /> {t("share_full_screen")}
					</Button>
					<Button autoFocus size="sm" variant="secondary" onClick={onExit}>
						{t("share_exit")}
					</Button>
				</div>
				<Progress
					aria-label={t("share_progress")}
					min={0}
					max={navigation.count}
					value={navigation.position}
					className="pointer-events-none absolute inset-x-0 top-0"
				>
					<ProgressTrack className="h-[3px] rounded-none bg-transparent">
						<ProgressIndicator className="rounded-none" />
					</ProgressTrack>
				</Progress>
				<div className="slides-present-body">
					<div className="slides-present-stage" {...swipe}>
						<div
							ref={canvasRef}
							className="slides-editor-canvas relative overflow-hidden"
							style={{
								background: slide.background,
								containerType: "inline-size",
							}}
						>
							<SlideBackground
								slide={slide}
								logo={slideDeckLogo(deck, index)}
								theme={deck.theme}
								index={index}
							/>
							{slideConnectorElements(slide.elements).map((element) => (
								<ReadOnlyElement
									key={element.id}
									element={element}
									theme={deck.theme}
									links
								/>
							))}
						</div>
					</div>
					{showNotes && (
						<aside
							aria-label={t("share_speaker_notes")}
							className="slides-present-notes overflow-y-auto whitespace-pre-wrap rounded-md p-4"
						>
							{slide.notes || t("share_no_notes")}
						</aside>
					)}
				</div>
				<div className="relative flex items-center justify-center gap-3">
					<Button
						size="sm"
						variant="secondary"
						aria-label={t("share_slide_previous")}
						disabled={navigation.previous === undefined}
						onClick={() => go(navigation.previous)}
					>
						<ArrowLeft size={16} />
					</Button>
					<PopoverRoot
						open={jumpOpen}
						onOpenChange={(open, eventDetails) => {
							if (!open && eventDetails.reason === "escape-key") {
								closeJumpOnEscape();
								return;
							}
							if (
								!open &&
								(eventDetails.reason === "outside-press" ||
									eventDetails.reason === "focus-out")
							) {
								jumpFinalFocusRef.current = false;
							}
							setJumpOpen(open);
						}}
					>
						<PopoverTrigger
							render={
								<Button
									ref={jumpTriggerRef}
									size="sm"
									variant="secondary"
									aria-label={t("share_jump")}
								/>
							}
						>
							<SquaresFour size={14} />
							<span className="tabular-nums">{navigation.label}</span>
						</PopoverTrigger>
						<PopoverContent
							align="center"
							side="top"
							container={dialogRef}
							finalFocus={() => {
								const returnToTrigger = jumpFinalFocusRef.current;
								jumpFinalFocusRef.current = true;
								return returnToTrigger;
							}}
							className="slides-present-jump max-h-[50vh] p-2"
						>
							<PopoverTitle className="sr-only">{t("share_jump")}</PopoverTitle>
							<nav
								aria-label={t("share_slides")}
								className="grid justify-center grid-cols-[repeat(auto-fill,2.5rem)] gap-1"
							>
								{slideIndices.map((candidateIndex) => {
									const candidate = deck.slides[candidateIndex]!;
									return (
										<Button
											key={candidate.id}
											size="sm"
											variant={candidateIndex === index ? "default" : "ghost"}
											aria-current={candidateIndex === index || undefined}
											aria-label={t("share_slide_named", {
												number: candidateIndex + 1,
												name: candidate.name,
											})}
											className="tabular-nums"
											onClick={() => {
												jumpFinalFocusRef.current = false;
												go(candidateIndex);
												setJumpOpen(false);
												dialogRef.current?.focus();
											}}
										>
											{candidateIndex + 1}
										</Button>
									);
								})}
							</nav>
						</PopoverContent>
					</PopoverRoot>
					<Button
						size="sm"
						variant="secondary"
						aria-label={t("share_slide_next")}
						disabled={navigation.next === undefined}
						onClick={() => go(navigation.next)}
					>
						<ArrowRight size={16} />
					</Button>
				</div>
			</DialogStage>
		</Dialog>
	);
}
