import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import { Collection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import type { osApi } from "@/lib/api";
import { humanize } from "@/lib/format";

type DomainClaim = NonNullable<
	Awaited<ReturnType<typeof osApi.sites.getCmsDomain>>
>;

function DnsRecordRow({
	kind,
	name,
	value,
}: {
	kind: string;
	name: string;
	value: string;
}) {
	return (
		<li className="grid gap-1 px-3 py-2.5 sm:grid-cols-[5rem_minmax(0,1fr)]">
			<Text role="caption" tone="secondary">
				{kind}
			</Text>
			<div className="min-w-0">
				<ClipboardText text={name} />
				<ClipboardText text={value} />
			</div>
		</li>
	);
}

export function DomainClaimPanel({
	claim,
	redirectTo,
	canConnect,
	verifying,
	onVerify,
	onRefresh,
	onRemove,
}: {
	claim: DomainClaim;
	redirectTo?: string;
	canConnect: boolean;
	verifying: boolean;
	onVerify: (claimId: string) => void;
	onRefresh: () => void;
	onRemove: (target: { claimId: string; hostname: string }) => void;
}) {
	return (
		<div className="space-y-3">
			<div className="flex flex-wrap items-center gap-2">
				<Text role="body" className="font-medium">
					{claim.hostname}
				</Text>
				<Badge variant={claim.status === "active" ? "outline" : "warning"}>
					{claim.status === "active"
						? "Working"
						: claim.status === "pending"
							? "Waiting for DNS: add these records"
							: claim.status === "provisioning"
								? "Setting up secure access"
								: "Removing domain"}
				</Badge>
			</div>
			{redirectTo ? (
				<Text as="p" role="body" tone="secondary">
					{claim.status === "active"
						? `HTTPS requests to ${claim.hostname} redirect to ${redirectTo} with a 301, preserving the path and query.`
						: "Add the www DNS records and verify. The HTTPS 301 redirect starts after www and its TLS certificate are active."}
				</Text>
			) : claim.status === "pending" ? (
				<Text as="p" role="body" tone="secondary">
					Add the ownership TXT record and the hostname record at your DNS
					provider, then verify the domain.
				</Text>
			) : null}
			{!redirectTo && claim.status === "provisioning" ? (
				<Text as="p" role="body" tone="secondary">
					Provisioning is in progress. Refresh status, or retry after five
					minutes if it does not finish.
				</Text>
			) : null}
			{claim.status !== "active" ? (
				<Collection>
					<DnsRecordRow
						kind="TXT"
						name={claim.txtName}
						value={claim.txtValue}
					/>
					<DnsRecordRow
						kind={!redirectTo && claim.isZoneApex ? "Apex alias" : "CNAME"}
						name={claim.hostname}
						value={claim.cnameTarget}
					/>
				</Collection>
			) : null}
			{!redirectTo && claim.status !== "active" ? (
				<Text as="p" role="caption" tone="secondary">
					{claim.isZoneApex
						? "At the root domain, use your provider's CNAME flattening or apex alias to point to this target. Once the apex and TLS certificate are active, set up www below."
						: "Verification completes after Cloudflare confirms the hostname and TLS certificate are active."}
				</Text>
			) : null}
			{claim.validationRecords.length ? (
				<div className="space-y-2">
					<Text as="p" role="body" className="font-medium">
						{redirectTo
							? "www TLS validation records"
							: "TLS validation records"}
					</Text>
					<Collection>
						{claim.validationRecords.map((record) => (
							<DnsRecordRow
								key={`${record.name}:${record.value}`}
								kind={record.type}
								name={record.name}
								value={record.value}
							/>
						))}
					</Collection>
				</div>
			) : null}
			{claim.status !== "active" &&
			(claim.providerStatus || claim.sslStatus) ? (
				<Text as="p" role="caption" tone="secondary">
					Provider: {humanize(claim.providerStatus ?? "Waiting")} · SSL:{" "}
					{humanize(claim.sslStatus ?? "Waiting")}
				</Text>
			) : null}
			<div className="flex flex-wrap gap-2">
				{canConnect &&
				(claim.status === "pending" || claim.status === "provisioning") ? (
					<Button
						size="sm"
						disabled={verifying}
						onClick={() => onVerify(claim.claimId)}
					>
						{verifying
							? "Checking…"
							: redirectTo
								? "Verify www"
								: claim.status === "provisioning"
									? "Retry provisioning"
									: "Verify domain"}
					</Button>
				) : null}
				<Button size="sm" variant="outline" onClick={onRefresh}>
					{redirectTo ? "Refresh www status" : "Refresh status"}
				</Button>
				{claim.status !== "removing" ? (
					<Button
						size="sm"
						variant="destructive"
						onClick={() =>
							onRemove({
								claimId: claim.claimId,
								hostname: claim.hostname,
							})
						}
					>
						{redirectTo ? "Remove www redirect" : "Remove domain"}
					</Button>
				) : null}
			</div>
		</div>
	);
}
