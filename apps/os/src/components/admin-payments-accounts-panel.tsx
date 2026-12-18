import { Plus } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { PAYMENT_NETWORK_PATTERN } from "@tedix/api-contract/schemas/mcp-payments";
import {
	PaymentList,
	PaymentTediName,
} from "@/components/admin-payments-shared";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Text } from "@/components/kumo/text";
import { errorMessage } from "@/lib/orpc-error";
import {
	mcpPaymentsAccountsQueryOptions,
	mcpPaymentsRegisterAccountMutationOptions,
} from "@/lib/query-options/billing";

export function PaymentAccountsPanel({
	canRegister,
}: {
	canRegister: boolean;
}) {
	const accounts = useQuery({
		...mcpPaymentsAccountsQueryOptions(),
		select: (data) => data.accounts,
	});
	const [dialogOpen, setDialogOpen] = useState(false);

	return (
		<Card>
			<CardHeader>
				<CardTitle>TedixPay accounts</CardTitle>
				<CardDescription>
					Payment accounts across this organization.
				</CardDescription>
				{canRegister && (
					<Button
						type="button"
						size="sm"
						variant="outline"
						className="w-fit"
						onClick={() => setDialogOpen(true)}
					>
						<Plus className="mr-1.5 h-3.5 w-3.5" />
						Register account
					</Button>
				)}
			</CardHeader>
			<CardContent>
				<PaymentList
					query={accounts}
					name="payment accounts"
					emptyMessage="No TedixPay accounts have been registered."
					renderRow={(account) => (
						<>
							<div className="flex items-start justify-between gap-2">
								<Text weight="medium" className="wrap-anywhere">
									{account.label}
								</Text>
								<Badge variant="outline" className="capitalize">
									{account.status}
								</Badge>
							</div>
							<Text role="label" tone="secondary" className="wrap-anywhere">
								{account.appSlug}
								{account.appSlug && account.tediId ? " · " : null}
								{account.tediId ? (
									<PaymentTediName tediId={account.tediId} />
								) : null}
								{account.appSlug || account.tediId ? null : "Organization"}
							</Text>
							<Text role="label" tone="secondary" className="wrap-anywhere">
								{account.asset} · {account.network}
							</Text>
							<Text role="label" className="wrap-anywhere">
								{account.publicAddress}
							</Text>
						</>
					)}
				/>
			</CardContent>
			{canRegister && (
				<RegisterPaymentAccountDialog
					open={dialogOpen}
					onOpenChange={setDialogOpen}
				/>
			)}
		</Card>
	);
}

const ACCOUNT_FIELDS = [
	{ name: "label", label: "Account name", maxLength: 120 },
	{ name: "publicAddress", label: "Public address", maxLength: 200 },
	{ name: "network", label: "Network", maxLength: 100 },
	{ name: "asset", label: "Asset", maxLength: 32 },
] as const;

const EMPTY_ACCOUNT_FORM = {
	label: "",
	publicAddress: "",
	network: "solana:devnet",
	asset: "USDC",
};

function RegisterPaymentAccountDialog({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const queryClient = useQueryClient();
	const [form, setForm] = useState(EMPTY_ACCOUNT_FORM);
	const registerAccount = useMutation({
		...mcpPaymentsRegisterAccountMutationOptions(),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: mcpPaymentsAccountsQueryOptions().queryKey,
			});
			setForm(EMPTY_ACCOUNT_FORM);
			onOpenChange(false);
		},
	});
	const input = {
		label: form.label.trim(),
		publicAddress: form.publicAddress.trim(),
		network: form.network.trim(),
		asset: form.asset.trim(),
	};
	const valid =
		Object.values(input).every(Boolean) &&
		PAYMENT_NETWORK_PATTERN.test(input.network);

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (registerAccount.isPending) return;
				if (!next) {
					registerAccount.reset();
					setForm(EMPTY_ACCOUNT_FORM);
				}
				onOpenChange(next);
			}}
		>
			<DialogContent showCloseButton={!registerAccount.isPending}>
				<DialogHeader>
					<DialogTitle>Register account</DialogTitle>
					<DialogDescription>
						Register a test account for this organization using a public
						address. A matching address, network, and asset updates the existing
						organization account to the test configuration.
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (valid && !registerAccount.isPending)
							registerAccount.mutate(input);
					}}
				>
					{ACCOUNT_FIELDS.map(({ name, label, maxLength }) => (
						<div key={name} className="grid gap-2">
							<Label htmlFor={`register-payment-${name}`}>{label}</Label>
							<Input
								id={`register-payment-${name}`}
								value={form[name]}
								maxLength={maxLength}
								required
								disabled={registerAccount.isPending}
								onChange={(event) =>
									setForm({ ...form, [name]: event.target.value })
								}
							/>
						</div>
					))}
					{input.network !== "" &&
						!PAYMENT_NETWORK_PATTERN.test(input.network) && (
							<Text role="label" tone="warning">
								Enter a network ID such as solana:devnet or eip155:8453.
							</Text>
						)}
					{registerAccount.isError && (
						<Alert variant="destructive">
							<AlertDescription>
								{errorMessage(
									registerAccount.error,
									"The account could not be registered",
								)}
							</AlertDescription>
						</Alert>
					)}
					<DialogFooter>
						<Button
							type="submit"
							loading={registerAccount.isPending}
							disabled={!valid}
						>
							Register account
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
