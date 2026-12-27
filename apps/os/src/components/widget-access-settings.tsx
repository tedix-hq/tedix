import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { osQuery } from "@/lib/os-query-options";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Card,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { Empty, EmptyHeader, EmptyTitle } from "@/components/kumo/empty";
import { Input } from "@/components/kumo/input";
import { Pagination } from "@/components/kumo/pagination";
import { ListSkeleton } from "@/components/list-skeleton";
import { InstallationAccess } from "@/components/widget-installation-access";

export function WidgetAccessSettings({
	initialBusinessId,
}: {
	initialBusinessId?: string;
}) {
	const [businessId, setBusinessId] = useState(initialBusinessId);
	const [search, setSearch] = useState("");
	const [offset, setOffset] = useState(0);
	const companies = useQuery(
		osQuery.tedis.listWidgetContacts.queryOptions({
			input: {
				kind: "companies",
				installationId: businessId,
				search: search.trim() || undefined,
				offset,
				limit: 50,
			},
		}),
	);
	const query = useQuery(
		osQuery.tedis.listWidgetAccessConfigurations.queryOptions({ input: {} }),
	);
	if (query.isPending || companies.isPending)
		return <ListSkeleton rows={2} rowClassName="h-40" />;
	if (query.isError || companies.isError)
		return (
			<LoadError
				title="Could not load who can use the assistant"
				error={query.error ?? companies.error}
				onRetry={() => {
					void query.refetch();
					void companies.refetch();
				}}
				retrying={query.isFetching || companies.isFetching}
			/>
		);
	if (!query.data.data.length)
		return (
			<Card>
				<CardHeader>
					<CardTitle>No business uses the assistant yet</CardTitle>
					<CardDescription>
						Once a business has the assistant on its site, you can choose here
						who may use it. This page cannot add a business.
					</CardDescription>
				</CardHeader>
			</Card>
		);
	return (
		<section className="grid gap-4" aria-label="Who can use the assistant">
			<p className="type-tedix-body text-kumo-subtle">
				Choose who can use the assistant at each business. A change applies as
				soon as you save it, also to chats that are already open. A reply that
				is being written may still finish.
			</p>
			{businessId && (
				<Button
					variant="secondary"
					className="w-fit"
					onClick={() => {
						setBusinessId(undefined);
						setOffset(0);
					}}
				>
					Show all businesses
				</Button>
			)}
			<Input
				aria-label="Search businesses"
				placeholder="Search businesses…"
				value={search}
				onChange={(event) => {
					setSearch(event.target.value);
					setOffset(0);
				}}
			/>
			<p className="type-tedix-body text-kumo-subtle">
				Search people identified by your application, including those who have
				not used the widget recently.
			</p>
			{companies.data.companies.map((company) => {
				const row = query.data.data.find(
					(config) => config.installationId === company.installationId,
				);
				return row ? (
					<InstallationAccess
						key={`${row.installationId}:${row.revision}`}
						row={row}
						companyName={company.name}
					/>
				) : null;
			})}
			{companies.data.companies.length === 0 && (
				<Empty appearance="quiet" aria-live="polite">
					<EmptyHeader>
						<EmptyTitle>No matching companies.</EmptyTitle>
					</EmptyHeader>
				</Empty>
			)}
			<Pagination
				page={offset / 50 + 1}
				perPage={50}
				totalCount={companies.data.total}
				setPage={(page) => setOffset((page - 1) * 50)}
				labels={{ navigation: "Pages of businesses" }}
			>
				<Pagination.Controls controls="simple" />
			</Pagination>
		</section>
	);
}
