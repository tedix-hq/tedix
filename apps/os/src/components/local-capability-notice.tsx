import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";

export function LocalBillingNotice() {
	return (
		<Alert>
			<AlertTitle>Billing is off locally</AlertTitle>
			<AlertDescription>
				Subscriptions and managed usage are not available in this local session.
				Paid Home replies use your configured inference provider; they are not
				runs by your saved worker. Check your provider account for charges.
			</AlertDescription>
		</Alert>
	);
}
