import type { DecisionCardPreferences } from "@tedix/api-contract/schemas/user-settings";
import { useEffect, useRef, useState } from "react";
import { Button } from "./kumo/button";
import { Textarea } from "./kumo/textarea";
import {
	decideForMeMode,
	type DecideForMeMode,
} from "@tedix/api-contract/utils/decision-card-preferences";
import { useOsPreferences } from "@/lib/use-os-preferences";
import { decisionText } from "@/shared/os-copy-decisions";
import { SegmentedControl } from "./kumo/segmented-control";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "./kumo/sheet";
import { Text } from "./kumo/text";

const LANGUAGES = [
	{ value: "en", label: "English" },
	{ value: "es", label: "Español" },
	{ value: "de", label: "Deutsch" },
	{ value: "fr", label: "Français" },
] as const;

/** One small sheet for how this person reads decision cards; display only. */
export function DecisionCardSettings({
	open,
	onOpenChange,
	cardType,
	defaultLayout,
}: {
	defaultLayout?: DecisionCardPreferences["density"];
	open: boolean;
	onOpenChange: (open: boolean) => void;
	cardType: string;
}) {
	const { query, save } = useOsPreferences();
	const preferences = query.data?.preferences;
	const cards: DecisionCardPreferences = preferences?.decisionCards ?? {};
	const [writingStyle, setWritingStyle] = useState(cards.writingStyle ?? "");
	const [failedSetting, setFailedSetting] = useState<
		keyof DecisionCardPreferences | null
	>(null);
	useEffect(
		() => setWritingStyle(cards.writingStyle ?? ""),
		[cards.writingStyle],
	);
	const update = <Key extends keyof DecisionCardPreferences>(
		setting: Key,
		value: DecisionCardPreferences[Key],
	) => {
		if (!preferences) return;
		setFailedSetting(null);
		save.mutate(
			{ ...preferences, decisionCards: { ...cards, [setting]: value } },
			{ onError: () => setFailedSetting(setting) },
		);
	};
	const saveError = (
		<div role="alert">
			<Text tone="error" role="caption">
				{decisionText("Could not save. Try again.")}
			</Text>
		</div>
	);
	const language = cards.language ?? "en";
	// Never-opened settings render nothing; once opened the sheet keeps its exit motion.
	const opened = useRef(false);
	if (open) opened.current = true;
	if (!opened.current) return null;
	return (
		<Sheet open={open} onOpenChange={onOpenChange}>
			<SheetContent size="sm">
				<SheetHeader>
					<SheetTitle>{decisionText("Card settings")}</SheetTitle>
					<SheetDescription>
						{decisionText(
							"How your decision cards look. This never answers a card for you unless you choose Auto.",
						)}
					</SheetDescription>
				</SheetHeader>
				<div
					className="grid gap-5 px-4 pb-6 sm:px-6"
					aria-busy={save.isPending}
				>
					<section className="grid gap-2">
						<Text weight="semibold">{decisionText("Writing style")}</Text>
						<Textarea
							aria-label={decisionText("Writing style")}
							value={writingStyle}
							maxLength={3000}
							rows={4}
							onChange={(event) => setWritingStyle(event.target.value)}
						/>
						<Text tone="secondary">
							{decisionText(
								"Tell Tedix how you want your cards, reminders and feed summaries written. These preferences belong to you.",
							)}
						</Text>
						<Button
							disabled={
								!preferences || writingStyle === (cards.writingStyle ?? "")
							}
							loading={save.isPending}
							onClick={() => update("writingStyle", writingStyle)}
						>
							{decisionText("Save writing style")}
						</Button>
						{failedSetting === "writingStyle" && saveError}
					</section>
					<section className="grid gap-2">
						<Text weight="semibold">{decisionText("Layout")}</Text>
						<SegmentedControl
							ariaLabel={decisionText("Layout")}
							value={cards.density ?? defaultLayout ?? "full"}
							onValueChange={(density) => update("density", density)}
							options={[
								{ value: "full", label: decisionText("Full") },
								{
									value: "compact",
									label: decisionText("Question and buttons"),
								},
							]}
						/>
						{failedSetting === "density" && saveError}
					</section>
					<section className="grid gap-2">
						<Text weight="semibold">{decisionText("Decide for me")}</Text>
						<SegmentedControl<DecideForMeMode>
							ariaLabel={decisionText("Decide for me")}
							value={decideForMeMode(cards, cardType)}
							onValueChange={(mode) =>
								update("decideForMe", {
									...cards.decideForMe,
									[cardType]: mode,
								})
							}
							options={[
								{ value: "ask", label: decisionText("Always ask") },
								{ value: "suggest", label: decisionText("Suggest") },
								{ value: "auto", label: decisionText("Auto when sure") },
							]}
						/>
						{failedSetting === "decideForMe" && saveError}
						<Text tone="secondary">
							{decisionText(
								"Auto picks the recommended answer of an easy-to-undo card after 5 seconds, while you can still stop it.",
							)}
						</Text>
					</section>
					<section className="grid gap-2">
						<Text weight="semibold">{decisionText("Summary language")}</Text>
						<SegmentedControl
							ariaLabel={decisionText("Summary language")}
							value={language}
							onValueChange={(value) =>
								update("language", value === "en" ? null : value)
							}
							options={LANGUAGES}
						/>
						{failedSetting === "language" && saveError}
						<Text tone="secondary">
							{decisionText("New and changed cards use it.")}
						</Text>
					</section>
				</div>
			</SheetContent>
		</Sheet>
	);
}
