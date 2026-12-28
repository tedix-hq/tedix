import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import { CaretDown } from "@phosphor-icons/react";
import {
	consentLines,
	missingPermissions,
} from "@/components/account-list-model";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";

function permissionState(
	capability: ConnectionInventoryRow["capabilities"][number],
): string {
	if (!capability.verified) return "Couldn't check";
	if (capability.state === "connected") return "Granted";
	if (capability.state === "needs_reauth") return "Sign-in needed";
	if (capability.state === "not_supported") return "Not available here";
	return "Not granted";
}

export function PermissionDetails({ row }: { row: ConnectionInventoryRow }) {
	const capabilities = row.capabilities ?? [];
	if (
		row.accountState === "present" &&
		capabilities.every((capability) => !capability.requiredScopes.length)
	)
		return (
			<Text role="label" tone="secondary">
				Tedix can't see this account's permissions.
			</Text>
		);
	if (
		!capabilities.length ||
		(capabilities.length === 1 &&
			capabilities[0]?.id === "access" &&
			capabilities[0].state === "connected" &&
			capabilities[0].verified)
	)
		return null;
	const lines = consentLines(row, missingPermissions(row));
	return (
		<Collapsible>
			<CollapsibleTrigger className="group w-fit">
				Permissions
				<CaretDown
					aria-hidden
					className="size-3.5 shrink-0 group-aria-expanded:rotate-180"
				/>
			</CollapsibleTrigger>
			<CollapsibleContent className="text-kumo-default type-tedix-label">
				<div className="ms-1 grid gap-2 border-s-2 border-kumo-line pb-1 ps-3">
					<PermissionList capabilities={capabilities} />
					{lines.length > 0 && (
						<div className="grid gap-1">
							<Text role="label" tone="secondary">
								On Google's consent screen, allow:
							</Text>
							<ul className="m-0 list-disc ps-4">
								{lines.map((line) => (
									<li key={line}>{line}</li>
								))}
							</ul>
						</div>
					)}
				</div>
			</CollapsibleContent>
		</Collapsible>
	);
}

function PermissionList({
	capabilities,
}: {
	capabilities: ConnectionInventoryRow["capabilities"];
}) {
	return (
		<ul className="m-0 grid list-none gap-1 p-0">
			{capabilities.map((capability) => (
				<li
					key={capability.id}
					data-connection-capability={capability.id}
					className="flex flex-wrap items-center gap-x-2"
				>
					<span>{capability.label}</span>
					<span className="text-kumo-subtle">
						{permissionState(capability)}
					</span>
					{(capability.state === "not_configured" ||
						capability.state === "needs_reauth") && (
						<Link
							href={capability.setupUrl}
							aria-label={`Set up ${capability.label}`}
							className="inline-flex min-h-8 items-center max-sm:min-h-11"
						>
							Grant access
						</Link>
					)}
				</li>
			))}
		</ul>
	);
}
