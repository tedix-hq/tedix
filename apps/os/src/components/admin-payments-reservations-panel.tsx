import { useQuery } from "@tanstack/react-query";
import { formatDateTime } from "@/components/admin-payments-format";
import { PaymentList } from "@/components/admin-payments-shared";
import { Badge } from "@/components/kumo/badge";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { Text } from "@/components/kumo/text";
import { mcpPaymentsReservationsQueryOptions } from "@/lib/query-options/billing";

export function PaymentReservationsPanel() {
	const reservations = useQuery({
		...mcpPaymentsReservationsQueryOptions(),
		select: (data) => data.reservations,
	});

	return (
		<Card>
			<CardHeader>
				<CardTitle>TedixPay reservations</CardTitle>
				<CardDescription>
					Recent reservations across this organization.
				</CardDescription>
			</CardHeader>
			<CardContent>
				<PaymentList
					query={reservations}
					name="payment reservations"
					emptyMessage="No TedixPay reservations have been recorded."
					renderRow={(reservation) => (
						<>
							<div className="flex items-start justify-between gap-2">
								<Text weight="medium" className="wrap-anywhere">
									{reservation.toolId}
								</Text>
								<Badge variant="outline" className="capitalize">
									{reservation.status}
								</Badge>
							</div>
							<Text role="label" tone="secondary" className="wrap-anywhere">
								{reservation.appSlug} · {reservation.network}
							</Text>
							<Text role="label" className="wrap-anywhere">
								{reservation.amount} {reservation.currency ?? reservation.asset}
							</Text>
							<Text role="label" tone="secondary">
								Expiry {formatDateTime(reservation.expiresAt)}
							</Text>
						</>
					)}
				/>
			</CardContent>
		</Card>
	);
}
