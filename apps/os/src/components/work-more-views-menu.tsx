import { DotsThree } from "@phosphor-icons/react";
import { useRouterState } from "@tanstack/react-router";
import { Fragment, useId } from "react";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuLabel,
	DropdownMenuLinkItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Text } from "@/components/kumo/text";
import { TabBarContent } from "@/components/tab-bar-content";
import { OsRouterLink } from "@/components/kumo/link-provider";
import {
	openableWorkViews,
	WORK_VIEWS,
	workViewsByGroup,
	type WorkView,
} from "@/lib/work-views";
import type { workAgentNavigation } from "@/lib/work-agent-navigation";
import { OS_COPY } from "@/shared/os-copy";

function viewLink(view: WorkView, tabHref: string | undefined) {
	if (tabHref) return <OsRouterLink to={tabHref} />;
	return view.to === "/work" || view.to === "/work/capacity" ? (
		<OsRouterLink to={view.to} search={view.search} />
	) : (
		<OsRouterLink to={view.to} />
	);
}

/**
 * The one quiet entry to every secondary Work view. Feed and Deck stay the
 * only primary views; this menu sits at the end of their row and never grows
 * into a tab bar.
 *
 * It lists only what opens: a view backed by a Work app appears once that app
 * is installed. Capacity is available without an installed Work app.
 */
export function WorkMoreViewsMenu({
	apps,
	agentNavigation,
}: {
	apps: Parameters<typeof openableWorkViews>[0];
	agentNavigation?: ReturnType<typeof workAgentNavigation>;
}) {
	const itemId = useId();
	const label = OS_COPY.workHome.moreViews;
	const selectedView = useRouterState({
		select: ({ location }) => {
			const pathname = location.pathname.replace(/\/$/, "");
			const search = location.search as Record<string, unknown>;
			return WORK_VIEWS.find((view) =>
				view.to === "/work"
					? pathname === view.to &&
						(!search.app || search.app === view.search.app) &&
						Object.entries(view.search).every(
							([key, value]) => search[key] === value,
						)
					: pathname === view.to || pathname.startsWith(`${view.to}/`),
			);
		},
	});
	const activeTab = agentNavigation?.tabs.find((tab) => tab.active);
	const activeViewId =
		activeTab?.id === "office" ? "agents" : (activeTab?.id ?? selectedView?.id);
	const activeView = WORK_VIEWS.find((view) => view.id === activeViewId);
	const groups = workViewsByGroup(
		openableWorkViews(apps).filter((view) => view.id !== "office"),
	);
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						variant="ghost"
						{...(activeView
							? {
									size: "sm" as const,
									"aria-label": `${label}: ${activeView.label}`,
								}
							: { size: "icon-sm" as const, "aria-label": label })}
						data-active={activeView ? "true" : undefined}
						className="shrink-0 text-kumo-subtle data-[active]:bg-kumo-tint data-[active]:text-kumo-default data-[popup-open]:bg-kumo-tint data-[popup-open]:text-kumo-default"
					>
						<TabBarContent
							icon={<DotsThree size={20} weight="bold" />}
							label={
								activeView ? (
									activeView.label
								) : (
									<span className="sm:hidden">{OS_COPY.workHome.more}</span>
								)
							}
						/>
					</Button>
				}
			/>
			<DropdownMenuContent
				side="top"
				align="end"
				collisionPadding={8}
				className="w-72 max-w-[calc(100vw-1rem)] sm:w-80"
			>
				{groups.map((group, index) => (
					<Fragment key={group.id}>
						{index > 0 && <DropdownMenuSeparator />}
						<DropdownMenuGroup>
							<DropdownMenuLabel>{group.label}</DropdownMenuLabel>
							{group.views.map((view) => (
								<DropdownMenuLinkItem
									key={view.id}
									data-work-view={view.id}
									// A link item stays open by default and would cover the page
									// it just opened.
									closeOnClick
									// The name is the view; its sentence is read as the description.
									aria-labelledby={`${itemId}-${view.id}`}
									aria-describedby={`${itemId}-${view.id}-about`}
									aria-current={activeView?.id === view.id ? "page" : undefined}
									render={viewLink(
										view,
										agentNavigation?.tabs.find((tab) => tab.id === view.id)
											?.href,
									)}
									className="items-start py-2 aria-[current=page]:bg-kumo-tint"
								>
									<span className="grid min-w-0 gap-0.5">
										<Text as="span" weight="medium" id={`${itemId}-${view.id}`}>
											{view.label}
										</Text>
										<Text
											as="span"
											role="caption"
											tone="secondary"
											id={`${itemId}-${view.id}-about`}
										>
											{view.description}
										</Text>
									</span>
								</DropdownMenuLinkItem>
							))}
						</DropdownMenuGroup>
					</Fragment>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
