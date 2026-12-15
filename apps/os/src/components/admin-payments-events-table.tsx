import { CheckCircle, Clock, Receipt, XCircle } from "@phosphor-icons/react";
import type { McpPaymentEvent } from "@tedix/api-contract/schemas/mcp-payments";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { type ReactNode, useState } from "react";
import {
	formatDateTime,
	formatMoney,
} from "@/components/admin-payments-format";
import { PaymentTediName } from "@/components/admin-payments-shared";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import {
	Collection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { ListLayout } from "@/components/kumo/page-shell";
import { Surface } from "@/components/kumo/surface";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { PAYMENT_EVENTS_LIMIT } from "@/lib/admin-payments-search";

const PAYMENT_EVENTS_PAGE_SIZE = 15;

export function PaymentEventsTable({
	events,
	onSelectReceipt,
	onRequestIncrease,
}: {
	events: McpPaymentEvent[];
	onSelectReceipt: (id: string) => void;
	onRequestIncrease: (event: McpPaymentEvent) => void;
}) {
	const [visibleCount, setVisibleCount] = useState(PAYMENT_EVENTS_PAGE_SIZE);
	const visibleEvents = events.slice(0, visibleCount);
	const showingCount = visibleEvents.length;
	const hasMoreEvents = showingCount < events.length;

	return (
		<ListLayout>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Payment events</SectionTitle>
					<SectionDescription>
						Latest events across all dates, up to {PAYMENT_EVENTS_LIMIT} events.
						The spending period does not change this list.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<Collection aria-label="Payment events" className="lg:hidden">
				{events.length === 0 ? (
					<li>
						<Empty
							appearance="inline"
							title="No payment events"
							description="No payment events match these filters."
						/>
					</li>
				) : (
					visibleEvents.map((event) => (
						<li key={event.id}>
							<article className="space-y-3 p-3">
								<header className="flex min-w-0 items-start justify-between gap-3">
									<div className="min-w-0">
										<Text weight="medium" className="break-words">
											{event.toolId}
										</Text>
										<Text role="label" tone="secondary" className="break-words">
											{event.appSlug}
											{event.tediId ? (
												<>
													{" · "}
													<PaymentTediName tediId={event.tediId} />
												</>
											) : null}
										</Text>
									</div>
									<StatusBadge event={event} />
								</header>
								<dl className="grid grid-cols-2 gap-x-4 gap-y-2">
									<div className="min-w-0">
										<dt className="text-kumo-subtle type-tedix-label">
											Amount
										</dt>
										<dd className="mt-0.5 text-kumo-default type-tedix-body">
											{formatMoney(event.amount, event.currency)}
											<span className="block break-words text-kumo-subtle type-tedix-label">
												{event.network}
											</span>
										</dd>
									</div>
									<div className="min-w-0">
										<dt className="text-kumo-subtle type-tedix-label">
											Budget
										</dt>
										<dd className="mt-1">
											<BudgetBadge event={event} />
										</dd>
									</div>
								</dl>
								<footer className="flex min-w-0 flex-wrap items-center justify-between gap-3 border-kumo-hairline border-t pt-2">
									<time dateTime={event.createdAt}>
										<Text as="span" role="label" tone="secondary">
											{formatDateTime(event.createdAt)}
										</Text>
									</time>
									{event.settled ? (
										<Button
											type="button"
											variant="outline"
											size="sm"
											onClick={() => onSelectReceipt(event.id)}
										>
											<Receipt className="mr-1.5 h-3.5 w-3.5" />
											View receipt
										</Button>
									) : isBudgetRejection(event) ? (
										<Button
											type="button"
											variant="outline"
											size="sm"
											onClick={() => onRequestIncrease(event)}
										>
											Request increase
										</Button>
									) : null}
								</footer>
							</article>
						</li>
					))
				)}
			</Collection>
			<Surface tier="panel" className="hidden overflow-hidden lg:block">
				<Table scrollLabel="Payment events">
					<TableHeader>
						<TableRow>
							<TableHead>Time</TableHead>
							<TableHead>Status</TableHead>
							<TableHead>Tool</TableHead>
							<TableHead>Amount</TableHead>
							<TableHead>Budget</TableHead>
							<TableHead className="text-right">Action</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{events.length === 0 ? (
							<TableRow>
								<TableCell
									colSpan={6}
									className="h-28 text-center text-kumo-subtle"
								>
									No payment events match these filters.
								</TableCell>
							</TableRow>
						) : (
							visibleEvents.map((event) => (
								<TableRow key={event.id}>
									<TableCell className="whitespace-nowrap text-kumo-subtle">
										{formatDateTime(event.createdAt)}
									</TableCell>
									<TableCell>
										<StatusBadge event={event} />
									</TableCell>
									<TableCell className="min-w-56">
										<Text weight="medium">{event.toolId}</Text>
										<Text role="label" tone="secondary">
											{event.appSlug}
											{event.tediId ? (
												<>
													{" · "}
													<PaymentTediName tediId={event.tediId} />
												</>
											) : null}
										</Text>
									</TableCell>
									<TableCell className="whitespace-nowrap">
										{formatMoney(event.amount, event.currency)}
										<Text role="label" tone="secondary">
											{event.network}
										</Text>
									</TableCell>
									<TableCell>
										<BudgetBadge event={event} />
									</TableCell>
									<TableCell className="text-right">
										{event.settled ? (
											<Button
												type="button"
												variant="outline"
												size="sm"
												onClick={() => onSelectReceipt(event.id)}
											>
												<Receipt className="mr-1.5 h-3.5 w-3.5" />
												View
											</Button>
										) : isBudgetRejection(event) ? (
											<Button
												type="button"
												variant="outline"
												size="sm"
												onClick={() => onRequestIncrease(event)}
											>
												Request increase
											</Button>
										) : (
											<Text as="span" role="label" tone="secondary">
												-
											</Text>
										)}
									</TableCell>
								</TableRow>
							))
						)}
					</TableBody>
				</Table>
			</Surface>
			{events.length > 0 ? (
				<div className="flex min-h-11 items-center justify-between gap-3 border-kumo-hairline border-t pt-3">
					<Text role="label" tone="secondary">
						Showing {showingCount} of {events.length} events
					</Text>
					{hasMoreEvents ? (
						<Button
							type="button"
							variant="outline"
							size="sm"
							onClick={() =>
								setVisibleCount((count) => count + PAYMENT_EVENTS_PAGE_SIZE)
							}
						>
							Show more
						</Button>
					) : null}
				</div>
			) : null}
		</ListLayout>
	);
}

/** Only a budget refusal tied to an agent can become an increase request. */
function isBudgetRejection(event: McpPaymentEvent) {
	return (
		event.status === "rejected" &&
		Boolean(event.tediId) &&
		asRecord(event.budgetDecision)?.reason === "budget_exceeded"
	);
}

function StatusBadge({ event }: { event: McpPaymentEvent }): ReactNode {
	if (event.status === "settled") {
		return (
			<Badge variant="success" className="gap-1">
				<CheckCircle className="h-3 w-3" />
				Settled
			</Badge>
		);
	}
	if (event.status === "rejected") {
		return (
			<Badge variant="error" className="gap-1">
				<XCircle className="h-3 w-3" />
				Rejected
			</Badge>
		);
	}
	return (
		<Badge variant="outline" className="gap-1">
			<Clock className="h-3 w-3" />
			Required
		</Badge>
	);
}

function BudgetBadge({ event }: { event: McpPaymentEvent }): ReactNode {
	const decision = asRecord(event.budgetDecision);
	if (decision) {
		return decision.allowed === false ? (
			<Badge variant="error">Denied</Badge>
		) : (
			<Badge variant="success">Allowed</Badge>
		);
	}
	return event.budgetPolicy ? (
		<Badge variant="outline">Policy</Badge>
	) : (
		<Text as="span" role="label" tone="secondary">
			-
		</Text>
	);
}
