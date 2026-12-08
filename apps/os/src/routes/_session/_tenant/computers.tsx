import {
	createFileRoute,
	Link,
	Outlet,
	useLocation,
} from "@tanstack/react-router";
import {
	Page,
	PageDescription,
	PageHeader,
	PageHeading,
	PageTitle,
} from "@/components/kumo/page";
import { KumoTabs } from "@/components/kumo/tabs";
import { useDocumentTitle } from "@/lib/use-document-title";

export const Route = createFileRoute("/_session/_tenant/computers")({
	component: ComputersLayout,
});

const TABS = [
	{ value: "computers", label: "Computers", to: "/computers" },
	{ value: "limits", label: "Limits", to: "/computers/limits" },
] as const;

function ComputersLayout() {
	const pathname = useLocation({ select: (location) => location.pathname });
	const tab = pathname.replace(/\/$/, "").endsWith("/limits")
		? "limits"
		: "computers";
	useDocumentTitle(tab === "limits" ? "Limits · Computers" : "Computers");
	return (
		<Page width="full">
			<PageHeader>
				<PageHeading>
					<PageTitle>Computers</PageTitle>
					<PageDescription>
						The computers your agents run on, what each agent is doing, and how
						much of each plan is left.
					</PageDescription>
				</PageHeading>
			</PageHeader>
			<KumoTabs
				aria-label="Computers sections"
				variant="underline"
				value={tab}
				tabs={TABS.map(({ value, label, to }) => ({
					value,
					label,
					nativeButton: false,
					render: <Link to={to} />,
				}))}
			/>
			<Outlet />
		</Page>
	);
}
