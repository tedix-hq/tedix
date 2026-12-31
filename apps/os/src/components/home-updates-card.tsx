import { useEffect, useId } from "react";
import {
	LayerCard,
	LayerCardPrimary,
	LayerCardSecondary,
} from "@/components/kumo/layer-card";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { formatCount } from "@/lib/format";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { germanCopy } from "@/shared/os-copy-de";
import type { HomeUpdateGroup } from "./home-updates-model";

const GERMAN_UPDATE_LABELS = {
	request: ["neue Anfrage", "neue Anfragen"],
	finished: ["Aufgabe abgeschlossen", "Aufgaben abgeschlossen"],
	failed: ["Aufgabe fehlgeschlagen", "Aufgaben fehlgeschlagen"],
	comment: ["neuer Kommentar", "neue Kommentare"],
	reply: ["neue Chatantwort", "neue Chatantworten"],
} satisfies Record<HomeUpdateGroup["category"], readonly [string, string]>;

export function HomeUpdatesCard({
	groups,
	partial,
	onShown,
}: {
	groups: HomeUpdateGroup[];
	partial: boolean;
	onShown: () => void;
}) {
	const heading = useId();
	useEffect(onShown, [onShown]);
	return (
		<LayerCard role="region" aria-labelledby={heading}>
			<LayerCardSecondary>
				<Text as="h2" id={heading} role="label" weight="semibold" tone="strong">
					{germanCopy("Since your last visit", "Seit deinem letzten Besuch")}
				</Text>
			</LayerCardSecondary>
			<LayerCardPrimary className="grid gap-2">
				<ul className="m-0 grid list-none gap-x-6 gap-y-2 p-0 sm:grid-cols-2 lg:grid-cols-3">
					{groups.map(({ category, labels, items }) => (
						<li key={category} className="grid min-w-0 content-start">
							<Link
								href={items[0]!.href}
								variant="collection"
								className="min-w-0"
								title={sanitizeUntrustedText(items[0]!.title)}
							>
								<div className="grid min-w-0">
									<Text as="h3" role="caption" tone="secondary">
										{formatCount(items.length)}{" "}
										{items.length === 1
											? germanCopy(labels[0], GERMAN_UPDATE_LABELS[category][0])
											: germanCopy(
													labels[1],
													GERMAN_UPDATE_LABELS[category][1],
												)}
									</Text>
									<span className="truncate text-kumo-link underline underline-offset-2 type-tedix-control">
										{sanitizeUntrustedText(items[0]!.title)}
									</span>
								</div>
							</Link>
						</li>
					))}
				</ul>
				{groups.some(({ items }) => items.length > 1) && (
					<details>
						<summary className="w-fit cursor-pointer type-tedix-control max-sm:min-h-11 max-sm:leading-11">
							{germanCopy("More updates", "Weitere Aktualisierungen")}
						</summary>
						<ul className="m-0 grid list-none gap-2 p-0 pt-2">
							{groups.flatMap(({ category, labels, items }) =>
								items.slice(1).map((item) => (
									<li key={item.id} className="min-w-0 wrap-anywhere">
										<Text as="span" role="caption" tone="secondary">
											{germanCopy(labels[0], GERMAN_UPDATE_LABELS[category][0])}{" "}
											·{" "}
										</Text>
										<Link href={item.href}>
											{sanitizeUntrustedText(item.title)}
										</Link>
									</li>
								)),
							)}
						</ul>
					</details>
				)}
				{partial && (
					<Text as="p" role="caption" tone="secondary">
						{germanCopy(
							"Showing the updates Home could load.",
							"Es werden nur die Aktualisierungen angezeigt, die geladen werden konnten.",
						)}{" "}
						<Link href="/inbox" variant="prose">
							{germanCopy("Open Inbox", "Posteingang öffnen")}
						</Link>
					</Text>
				)}
			</LayerCardPrimary>
		</LayerCard>
	);
}
