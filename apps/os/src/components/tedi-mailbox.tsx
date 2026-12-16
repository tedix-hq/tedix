import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	tediDetailQueryOptions,
	tediEmailAddressesQueryOptions,
} from "@/lib/query-options/tedis";
import { AddressCard } from "@/components/mailbox-address-card";
import { InboxCard } from "@/components/mailbox-inbox";
import { SenderPolicyCard } from "@/components/mailbox-sender-policy";
import {
	TrustedRecipientsCard,
	useCanManageTrustedRecipients,
} from "@/components/mailbox-trusted-recipients";

export function TediMailbox({ tediId }: { tediId: string }) {
	const tedi = useQuery(tediDetailQueryOptions(tediId));
	const addresses = useQuery(tediEmailAddressesQueryOptions(tediId));
	const canManageTrusted = useCanManageTrustedRecipients();

	const rows = addresses.data?.addresses ?? [];
	const policyAddress =
		rows.find((row) => row.kind === "primary") ?? rows[0] ?? null;

	return (
		<div className="space-y-4" data-testid="tedi-mailbox">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Email</SectionTitle>
					<SectionDescription>
						This tedi's addresses, who may write to it, and recent mail.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{tedi.isError && (
				<LoadError
					title="Tedi details are unavailable"
					error={tedi.error}
					onRetry={() => void tedi.refetch()}
					retrying={tedi.isFetching}
					className="[overflow-wrap:anywhere]"
				/>
			)}
			{addresses.isPending && <ListSkeleton rows={2} rowClassName="h-24" />}
			{addresses.isError && (
				<LoadError
					title="Email could not be loaded"
					error={addresses.error}
					onRetry={() => void addresses.refetch()}
					retrying={addresses.isFetching}
					className="[overflow-wrap:anywhere]"
				/>
			)}
			{addresses.isSuccess && rows.length === 0 && tedi.isPending && (
				<ListSkeleton rows={1} rowClassName="h-24" />
			)}
			{(rows.length > 0 || (addresses.isSuccess && tedi.data)) && (
				<AddressCard
					key={`addresses:${tediId}`}
					tediId={tediId}
					slug={tedi.data?.slug ?? null}
					addresses={rows}
				/>
			)}
			{policyAddress && (
				<SenderPolicyCard
					key={`policy:${tediId}`}
					tediId={tediId}
					address={policyAddress}
				/>
			)}
			{canManageTrusted && (
				<TrustedRecipientsCard key={`trusted:${tediId}`} tediId={tediId} />
			)}
			{rows.length > 0 && <InboxCard key={`inbox:${tediId}`} tediId={tediId} />}
		</div>
	);
}
