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
import type { HomeUpdateGroup } from "./home-updates-model";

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
					Since your last visit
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
										{labels[items.length === 1 ? 0 : 1]}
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
							More updates
						</summary>
						<ul className="m-0 grid list-none gap-2 p-0 pt-2">
							{groups.flatMap(({ labels, items }) =>
								items.slice(1).map((item) => (
									<li key={item.id} className="min-w-0 wrap-anywhere">
										<Text as="span" role="caption" tone="secondary">
											{labels[0]} ·{" "}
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
						Showing the updates Home could load.{" "}
						<Link href="/inbox" variant="prose">
							Open Inbox
						</Link>
					</Text>
				)}
			</LayerCardPrimary>
		</LayerCard>
	);
}
