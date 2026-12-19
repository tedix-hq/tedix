import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { EmbeddedContactCompany } from "@tedix/api-contract/schemas/embedded-contact";
import { evaluateEmbeddedWidgetAccess } from "@tedix/api-contract/schemas/embedded-widget-access";
import { osQuery } from "@/lib/os-query-options";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
	CardDescription,
} from "@/components/kumo/card";
import { Empty, EmptyHeader, EmptyTitle } from "@/components/kumo/empty";
import { Input } from "@/components/kumo/input";
import { Pagination } from "@/components/kumo/pagination";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	Table,
	TableHeader,
	TableBody,
	TableRow,
	TableHead,
	TableCell,
} from "@/components/kumo/table";

import {
	widgetBusinessLabel,
	widgetContactTime,
	widgetPersonLabel,
} from "@/components/widget-contact-labels";
import {
	WidgetContactProfile,
	type WidgetContactSelection,
} from "@/components/widget-contact-profile";

export function WidgetContacts({
	onAudience,
}: {
	onAudience: (installationId: string) => void;
}) {
	const [kind, setKind] = useState<"people" | "companies">("people");
	const [search, setSearch] = useState("");
	const [offset, setOffset] = useState(0);
	const [business, setBusiness] = useState<EmbeddedContactCompany>();
	const [profile, setProfile] = useState<WidgetContactSelection | null>(null);
	const directory = useQuery(
		osQuery.tedis.listWidgetContacts.queryOptions({
			input: {
				kind,
				search: search.trim() || undefined,
				installationId: business?.installationId,
				offset,
				limit: 50,
			},
		}),
	);
	const access = useQuery(
		osQuery.tedis.listWidgetAccessConfigurations.queryOptions({ input: {} }),
	);
	const companies = directory.data?.companies ?? [];
	const people = directory.data?.people ?? [];
	const configs = new Map(
		(access.data?.data ?? []).map((row) => [row.installationId, row]),
	);
	const changeKind = (next: "people" | "companies") => {
		setKind(next);
		setOffset(0);
	};
	return (
		<section className="grid gap-4" aria-label="Widget customers">
			<Card>
				<CardHeader>
					<CardTitle>People & companies</CardTitle>
					<CardDescription>
						Find customer profiles and manage who can use your assistant.
					</CardDescription>
				</CardHeader>
				<CardContent className="grid gap-4">
					<SegmentedControl
						ariaLabel="Customer directory"
						value={kind}
						onValueChange={changeKind}
						options={[
							{ value: "people", label: "People" },
							{ value: "companies", label: "Companies" },
						]}
					/>
					<Input
						aria-label="Search customers"
						placeholder={
							kind === "people"
								? "Search name, email or user ID…"
								: "Search company name or ID…"
						}
						value={search}
						onChange={(event) => {
							setSearch(event.target.value);
							setOffset(0);
						}}
					/>
					{business && (
						<div className="flex flex-wrap items-center gap-2">
							<p>
								Company: {widgetBusinessLabel(business)} · Company ID{" "}
								{business.externalTenantId}
							</p>
							<Button
								className="w-fit"
								variant="secondary"
								onClick={() => {
									setBusiness(undefined);
									setOffset(0);
								}}
							>
								Show all companies
							</Button>
						</div>
					)}
					{directory.isPending ? (
						<ListSkeleton rows={5} rowClassName="h-12" />
					) : directory.isError ? (
						<LoadError
							title="Customers unavailable"
							error={directory.error}
							onRetry={() => {
								void directory.refetch();
							}}
							retrying={directory.isFetching}
							help="Try refreshing the directory."
						/>
					) : (
						<>
							{access.isError && (
								<LoadError
									title="Widget access settings could not be loaded"
									error={access.error}
									onRetry={() => {
										void access.refetch();
									}}
									retrying={access.isFetching}
								/>
							)}
							{kind === "people" ? (
								<Table scrollLabel="Widget people">
									<TableHeader>
										<TableRow>
											<TableHead>Person</TableHead>
											<TableHead>Company</TableHead>
											<TableHead>Access</TableHead>
											<TableHead>Last seen</TableHead>
										</TableRow>
									</TableHeader>
									<TableBody>
										{people.map((user) => {
											const employer = companies.find(
												(row) => row.installationId === user.installationId,
											);
											const config = configs.get(user.installationId);
											const allowed = config
												? evaluateEmbeddedWidgetAccess(config, user.hostUserId)
														.allowed
												: undefined;
											return (
												<TableRow
													key={`${user.installationId}:${user.hostUserId}`}
												>
													<TableCell>
														<Button
															variant="ghost"
															className="h-auto justify-start whitespace-normal text-left underline"
															onClick={() =>
																setProfile({
																	installationId: user.installationId,
																	hostUserId: user.hostUserId,
																})
															}
														>
															{widgetPersonLabel(user)}
														</Button>
														{user.email && (
															<p className="text-kumo-subtle">{user.email}</p>
														)}
														<p className="text-kumo-subtle">
															User ID {user.hostUserId}
														</p>
													</TableCell>
													<TableCell>
														<Button
															variant="ghost"
															onClick={() =>
																setProfile({
																	installationId: user.installationId,
																})
															}
														>
															{employer
																? widgetBusinessLabel(employer)
																: `Company ${user.externalTenantId}`}
														</Button>
													</TableCell>
													<TableCell>
														<Badge variant={allowed ? "success" : "secondary"}>
															{allowed === undefined
																? "Unavailable"
																: allowed
																	? "Allowed"
																	: "Not allowed"}
														</Badge>
													</TableCell>
													<TableCell>
														{widgetContactTime(user.lastSeenAt)}
													</TableCell>
												</TableRow>
											);
										})}
									</TableBody>
								</Table>
							) : (
								<Table scrollLabel="Widget companies">
									<TableHeader>
										<TableRow>
											<TableHead>Company</TableHead>
											<TableHead>Access</TableHead>
											<TableHead>Last seen</TableHead>
										</TableRow>
									</TableHeader>
									<TableBody>
										{companies.map((row) => {
											const config = configs.get(row.installationId);
											return (
												<TableRow key={row.installationId}>
													<TableCell>
														<Button
															variant="ghost"
															className="underline"
															onClick={() =>
																setProfile({
																	installationId: row.installationId,
																})
															}
														>
															{widgetBusinessLabel(row)}
														</Button>
														<p className="text-kumo-subtle">
															Company ID {row.externalTenantId}
														</p>
													</TableCell>
													<TableCell>
														<Badge>
															{config
																? config.status === "active" &&
																	config.policy.enabled
																	? "On"
																	: "Off"
																: "Unavailable"}
														</Badge>
													</TableCell>
													<TableCell>
														{widgetContactTime(row.lastSeenAt)}
													</TableCell>
												</TableRow>
											);
										})}
									</TableBody>
								</Table>
							)}
							{(kind === "people" ? people.length : companies.length) === 0 && (
								<Empty appearance="quiet" aria-live="polite">
									<EmptyHeader>
										<EmptyTitle>No matching customers.</EmptyTitle>
									</EmptyHeader>
								</Empty>
							)}
							<Pagination
								page={offset / 50 + 1}
								perPage={50}
								totalCount={directory.data.total}
								setPage={(page) => setOffset((page - 1) * 50)}
								labels={{ navigation: "Customer pages" }}
							>
								<Pagination.Info>
									{({ totalCount }) => `${totalCount ?? 0} ${kind}`}
								</Pagination.Info>
								<Pagination.Controls controls="simple" />
							</Pagination>
						</>
					)}
				</CardContent>
			</Card>
			<WidgetContactProfile
				profile={profile}
				policy={
					profile
						? access.data?.data.find(
								(row) => row.installationId === profile.installationId,
							)
						: undefined
				}
				onClose={() => setProfile(null)}
				onAudience={onAudience}
				onViewPeople={(company) => {
					setBusiness(company);
					setKind("people");
					setSearch("");
					setOffset(0);
				}}
			/>
		</section>
	);
}
