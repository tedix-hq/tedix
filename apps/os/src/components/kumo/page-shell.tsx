import {
	createContext,
	useContext,
	useId,
	useState,
	type ComponentProps,
	type ReactNode,
	type Ref,
} from "react";
import { createPortal } from "react-dom";

import { Breadcrumbs } from "@/components/kumo/breadcrumbs";
import {
	OsTopbarActionsTargetContext,
	OsTopbarBreadcrumbsTargetContext,
} from "@/components/os-topbar-actions-context";

import { InlineCopyText } from "@/components/kumo/clipboard-text";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
import {
	Page,
	PageActions,
	PageDescription,
	PageHeader,
	PageHeading,
	PageMeta,
	PageTitle,
	PageToolbar,
} from "@/components/kumo/page";
import { Skeleton } from "@/components/kumo/skeleton";
import { cn } from "@/lib/utils";

const PageActionTargetContext = createContext<HTMLElement | null | undefined>(
	undefined,
);

/**
 * Puts a tab's main button in the page header, where every other page has it,
 * while the tab keeps the state the button needs. Outside a `PageShell` the
 * button stays where it is written.
 */
function PageAction({ children }: { children: ReactNode }) {
	const target = useContext(PageActionTargetContext);
	if (target === undefined) return children;
	return target && createPortal(children, target);
}

/**
 * The one frame for a top-level OS page: an optional trail above, a title with
 * a short description and the main action, then tabs, then the page body.
 * While the page's data loads, `isPending` draws the header as a skeleton of
 * the same shape so the layout holds still when the title arrives.
 */
function PageShell({
	title,
	titleRef,
	description,
	descriptionClassName,
	announceDescription,
	actions,
	above,
	tabs,
	isPending = false,
	width = "full",
	className,
	children,
	...props
}: Omit<ComponentProps<typeof Page>, "title"> & {
	title?: ReactNode;
	/** Makes the title focusable so a step change can move focus to it. */
	titleRef?: Ref<HTMLHeadingElement>;
	description?: ReactNode;
	descriptionClassName?: string;
	announceDescription?: boolean;
	/** The page's primary action, on the right of the title. */
	actions?: ReactNode;
	/** Navigation shown above the title, such as the account-scope links. */
	above?: ReactNode;
	/** Tabs that switch what the page shows, under the title. */
	tabs?: ReactNode;
	/** Draw the header as a skeleton while the page loads. */
	isPending?: boolean;
}) {
	const [actionTarget, setActionTarget] = useState<HTMLElement | null>(null);
	return (
		<Page width={width} className={cn("type-tedix-body", className)} {...props}>
			{above}
			{isPending ? (
				<PageHeader>
					<div
						data-slot="page-header-skeleton"
						role="status"
						aria-busy="true"
						aria-label="Loading page"
						className="grid min-w-0 gap-2"
					>
						<Skeleton className="h-7 w-56 max-w-full" />
						<Skeleton className="h-5 w-80 max-w-full" />
					</div>
				</PageHeader>
			) : (
				<PageHeader>
					<PageHeading>
						<PageTitle ref={titleRef} tabIndex={titleRef ? -1 : undefined}>
							{title}
						</PageTitle>
						{description ? (
							<PageDescription
								aria-live={announceDescription ? "polite" : undefined}
								className={descriptionClassName}
							>
								{description}
							</PageDescription>
						) : null}
					</PageHeading>
					<PageActions
						ref={setActionTarget}
						className="empty:hidden max-sm:ms-0"
					>
						{actions}
					</PageActions>
				</PageHeader>
			)}
			<PageActionTargetContext value={actionTarget}>
				{tabs}
				{children}
			</PageActionTargetContext>
		</Page>
	);
}

/** Places a canvas page's navigation and controls in the OS top bar. */
function ShellPageChrome({
	breadcrumbs,
	leading,
	actions,
}: {
	breadcrumbs: ComponentProps<typeof Breadcrumbs>["items"];
	leading?: ReactNode;
	actions?: ReactNode;
}) {
	const breadcrumbTarget = useContext(OsTopbarBreadcrumbsTargetContext);
	const actionsTarget = useContext(OsTopbarActionsTargetContext);
	return (
		<>
			{breadcrumbTarget &&
				createPortal(
					<>
						{leading}
						<Breadcrumbs items={breadcrumbs} />
					</>,
					breadcrumbTarget,
				)}
			{actionsTarget && actions && createPortal(actions, actionsTarget)}
		</>
	);
}

/**
 * The one layout for a list: a toolbar (search and main action), filters,
 * then the table or, when there is nothing to show, an empty state.
 */
function ListLayout({
	toolbar,
	toolbarProps,
	filters,
	empty,
	isEmpty = false,
	className,
	children,
	...props
}: Omit<ComponentProps<"div">, "children"> & {
	/** Search box and list actions. */
	toolbar?: ReactNode;
	toolbarProps?: Omit<ComponentProps<typeof PageToolbar>, "children">;
	/** Status or type filters, shown beside the search. */
	filters?: ReactNode;
	/** Shown instead of the list when `isEmpty` is true. */
	empty?: ReactNode;
	isEmpty?: boolean;
	/** The table or collection. */
	children?: ReactNode;
}) {
	return (
		<div
			data-slot="list-layout"
			className={cn("grid min-w-0 gap-3", className)}
			{...props}
		>
			{filters || toolbar ? (
				<PageToolbar
					appearance="inline"
					aria-label="List controls"
					{...toolbarProps}
				>
					{filters ? <div className="min-w-0 lg:w-fit">{filters}</div> : null}
					{toolbar}
				</PageToolbar>
			) : null}
			{isEmpty ? empty : children}
		</div>
	);
}

/**
 * The one layout for an object's page (master-detail): a back link to the
 * list, the heading with status and facts, the primary action and a '⋯' menu,
 * tabs with Overview first, then the tab's content beside a summary panel of
 * key facts. While the object loads the header is a skeleton of the same
 * shape; a failed read shows `error` in its place.
 */
function DetailLayout({
	back,
	leading,
	title,
	description,
	status,
	meta,
	actions,
	menu,
	menuLabel = "More actions",
	tabs,
	stickyTabs = false,
	summary,
	summaryLabel = "Summary",
	isPending = false,
	error,
	width = "full",
	children,
	...props
}: Omit<ComponentProps<typeof Page>, "title"> & {
	/** `PageBack` that restores the list the person came from. */
	back: ReactNode;
	/** An avatar or icon before the title. */
	leading?: ReactNode;
	title?: ReactNode;
	description?: ReactNode;
	/** The object's state as one badge. */
	status?: ReactNode;
	/** Short facts after the status, one `<li>` each. */
	meta?: ReactNode;
	/** The one primary action. */
	actions?: ReactNode;
	/** `DropdownMenuItem`s for the '⋯' menu beside the primary action. */
	menu?: ReactNode;
	menuLabel?: string;
	/** Tabs, Overview first. Never nest a second tab bar inside a tab. */
	tabs?: ReactNode;
	/** Keep the tabs visible while scrolling on desktop. */
	stickyTabs?: boolean;
	/** Key facts (`DetailFacts`) shown to the right; above the content on phones. */
	summary?: ReactNode;
	summaryLabel?: string;
	isPending?: boolean;
	/** An inline error with a retry, shown when the object could not be read. */
	error?: ReactNode;
}) {
	return (
		<Page
			width={width}
			data-layout="detail"
			{...props}
			className={cn("type-tedix-body", props.className)}
		>
			{back}
			<div className="grid min-w-0 gap-4">
				{isPending ? (
					<div
						data-slot="detail-header-skeleton"
						role="status"
						aria-busy="true"
						aria-label="Loading page"
						className="flex min-w-0 items-start gap-3"
					>
						{leading !== undefined ? (
							<Skeleton className="size-10 shrink-0 rounded-full" />
						) : null}
						<div className="grid min-w-0 flex-1 gap-2">
							<Skeleton className="h-7 w-56 max-w-full" />
							<Skeleton className="h-5 w-80 max-w-full" />
							<Skeleton className="h-5 w-40" />
						</div>
					</div>
				) : error ? (
					error
				) : (
					<PageHeader className={leading ? "sm:items-start" : undefined}>
						<div className="flex min-w-0 items-start gap-3">
							{leading}
							<PageHeading>
								<PageTitle className="break-words">{title}</PageTitle>
								{description ? (
									<PageDescription className="break-words">
										{description}
									</PageDescription>
								) : null}
								{status || meta ? (
									<PageMeta>
										{status ? <li>{status}</li> : null}
										{meta}
									</PageMeta>
								) : null}
							</PageHeading>
						</div>
						{actions || menu ? (
							<PageActions className="max-sm:ms-0">
								{actions}
								{menu ? (
									<RowActionsMenu label={menuLabel} size="icon">
										{menu}
									</RowActionsMenu>
								) : null}
							</PageActions>
						) : null}
					</PageHeader>
				)}
				{stickyTabs ? null : tabs}
			</div>
			{stickyTabs && tabs ? (
				<div className="min-w-0 bg-kumo-canvas lg:sticky lg:top-0 lg:z-20 lg:before:pointer-events-none lg:before:absolute lg:before:-inset-x-px lg:before:-top-6 lg:before:bottom-0 lg:before:bg-kumo-canvas">
					{tabs}
				</div>
			) : null}
			<div
				data-slot="detail-body"
				className={cn(
					"grid min-w-0 gap-8",
					summary && "lg:grid-cols-[minmax(0,1fr)_17rem] lg:items-start",
				)}
			>
				<div data-slot="detail-content" className="grid min-w-0 gap-8">
					{children}
				</div>
				{summary ? (
					<aside
						data-slot="detail-summary"
						aria-label={summaryLabel}
						className="max-lg:order-first lg:sticky lg:top-0"
					>
						{summary}
					</aside>
				) : null}
			</div>
		</Page>
	);
}

/** Key facts as label and value rows, for `DetailLayout`'s summary panel. */
function DetailFacts({ className, ...props }: ComponentProps<"dl">) {
	return (
		<dl
			data-slot="detail-facts"
			className={cn(
				"m-0 grid min-w-0 divide-y divide-kumo-hairline rounded-xl border border-kumo-line bg-kumo-base px-3",
				"max-lg:grid-cols-2 max-lg:divide-y-0 max-lg:gap-x-4 max-lg:py-2",
				className,
			)}
			{...props}
		/>
	);
}

function DetailFact({
	label,
	children,
}: {
	label: ReactNode;
	children: ReactNode;
}) {
	return (
		<div
			data-slot="detail-fact"
			className="grid min-w-0 content-start gap-0.5 py-2.5 max-lg:py-1.5"
		>
			<dt className="text-kumo-subtle type-tedix-label">{label}</dt>
			<dd className="m-0 min-w-0 wrap-anywhere text-kumo-default type-tedix-body">
				{children}
			</dd>
		</div>
	);
}

/** An ID: mono and secondary, behind a copy button. Never the primary label. */
function CopyableId({ value, label }: { value: string; label: string }) {
	const id = useId();
	return (
		<InlineCopyText
			value={value}
			id={id}
			aria-labelledby={`${id} ${id}-value`}
			labels={{ copyAction: `Copy ${label}`, copied: `${label} copied` }}
			className="max-w-full min-w-0 justify-start rounded-md font-mono text-kumo-subtle type-tedix-label hover:bg-kumo-tint coarse:-my-3"
		>
			<span id={`${id}-value`} className="min-w-0 truncate">
				{value}
			</span>
		</InlineCopyText>
	);
}

export {
	CopyableId,
	DetailFact,
	DetailFacts,
	DetailLayout,
	ListLayout,
	PageAction,
	PageShell,
	ShellPageChrome,
};
