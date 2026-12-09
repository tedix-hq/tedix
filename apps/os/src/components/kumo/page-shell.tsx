import type { ComponentProps, ReactNode } from "react";

import {
	Page,
	PageActions,
	PageDescription,
	PageHeader,
	PageHeading,
	PageTitle,
	PageToolbar,
} from "@/components/kumo/page";
import { cn } from "@/lib/utils";

/**
 * The one frame for a top-level OS page: an optional trail above, a title with
 * a short description and the main action, then tabs, then the page body.
 */
function PageShell({
	title,
	description,
	descriptionClassName,
	announceDescription,
	actions,
	above,
	tabs,
	divided = false,
	width = "xl",
	className,
	children,
	...props
}: Omit<ComponentProps<typeof Page>, "title"> & {
	title: ReactNode;
	description?: ReactNode;
	descriptionClassName?: string;
	announceDescription?: boolean;
	/** The page's primary action, on the right of the title. */
	actions?: ReactNode;
	/** Navigation shown above the title, such as the account-scope links. */
	above?: ReactNode;
	/** Tabs that switch what the page shows, under the title. */
	tabs?: ReactNode;
	divided?: boolean;
}) {
	return (
		<Page width={width} className={className} {...props}>
			{above}
			<PageHeader divided={divided}>
				<PageHeading>
					<PageTitle>{title}</PageTitle>
					{description ? (
						<PageDescription
							aria-live={announceDescription ? "polite" : undefined}
							className={descriptionClassName}
						>
							{description}
						</PageDescription>
					) : null}
				</PageHeading>
				{actions ? (
					<PageActions className="max-sm:ms-0">{actions}</PageActions>
				) : null}
			</PageHeader>
			{tabs}
			{children}
		</Page>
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

export { ListLayout, PageShell };
