import { Breadcrumbs as KumoBreadcrumbs } from "@cloudflare/kumo/components/breadcrumbs";
import type { ReactNode } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

type BreadcrumbItem = { label: string; href?: string; content?: ReactNode };

function BreadcrumbTitle({
	label,
	focusable = false,
}: {
	label: string;
	focusable?: boolean;
}) {
	return (
		<Tooltip>
			<TooltipTrigger
				render={
					<span
						className="block max-w-full truncate rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-kumo-focus"
						tabIndex={focusable ? 0 : undefined}
					>
						{label}
					</span>
				}
			/>
			<TooltipContent role="tooltip">{label}</TooltipContent>
		</Tooltip>
	);
}

/** Section headings are labels; only actual destinations belong in the trail. */
export function Breadcrumbs({
	items,
	section,
}: {
	items: readonly BreadcrumbItem[];
	section?: string;
}) {
	// Small screens drop the section only when there are several crumbs to
	// fit; a one-page trail such as Settings › Billing keeps it.
	const sectionClass = items.length > 1 ? "max-sm:hidden" : "";
	return (
		<div className="flex min-w-0 items-center gap-1.5 type-tedix-control">
			{section ? (
				<>
					<span className={`shrink-0 text-kumo-subtle ${sectionClass}`}>
						{section}
					</span>
					<span
						aria-hidden="true"
						className={`text-kumo-inactive ${sectionClass}`}
					>
						›
					</span>
				</>
			) : null}
			<KumoBreadcrumbs
				size="sm"
				className="mr-0 h-auto min-w-0 overflow-clip type-tedix-control [overflow-clip-margin:0.25rem] [&_.truncate]:min-w-0 [&_.truncate]:overflow-clip [&_.truncate]:[overflow-clip-margin:0.25rem] max-sm:[&>div:first-child>span:first-child:not(:last-child)]:hidden max-sm:[&>div:first-child>span:first-child+span]:hidden [&_[aria-current=page]]:text-kumo-default [&_[data-kumo-part=link]]:min-w-0 [&_[data-kumo-part=link]]:max-w-64 max-sm:[&_[data-kumo-part=link]]:max-w-28 [&_[data-kumo-part=link]>span]:min-w-0 [&_[data-kumo-part=link]>span]:truncate"
			>
				{items.flatMap((item, index) => [
					...(index
						? [<KumoBreadcrumbs.Separator key={`separator-${index}`} />]
						: []),
					item.href ? (
						<KumoBreadcrumbs.Link key={index} href={item.href}>
							<BreadcrumbTitle label={item.label} />
						</KumoBreadcrumbs.Link>
					) : (
						<KumoBreadcrumbs.Current key={index}>
							{item.content ?? <BreadcrumbTitle label={item.label} focusable />}
						</KumoBreadcrumbs.Current>
					),
				])}
			</KumoBreadcrumbs>
		</div>
	);
}
