import type { ConnectionProvider } from "@tedix/api-contract/schemas/connections";
import { CheckCircle, MinusCircle, Warning } from "@phosphor-icons/react";
import {
	friendlyProviderName,
	type AccountStatus,
} from "@/components/account-list-model";
import { AppLogo } from "@/components/app-logo";
import { Badge } from "@/components/kumo/badge";

export function ProviderLogo({
	provider,
	className,
}: {
	provider: ConnectionProvider;
	className?: string;
}) {
	return (
		<AppLogo
			id={provider.appId}
			name={friendlyProviderName(provider)}
			providerLogoUrl={provider.logoUrl}
			size="sm"
			className={className}
			decorative
		/>
	);
}

const statusStyle = {
	connected: { icon: CheckCircle, variant: "success" },
	attention: { icon: Warning, variant: "warning" },
	unchecked: { icon: MinusCircle, variant: "secondary" },
	available: { icon: MinusCircle, variant: "secondary" },
} as const;

const compactStatusLabels: Record<string, string> = {
	"Connected · Limited access": "Limited",
	"Status not checked": "Unchecked",
	"Sign-in expired": "Expired",
	"Sign-in required": "Sign in",
	"Sign-in not finished": "Incomplete",
	"Key stopped working": "Key invalid",
	"Provider refused the key": "Refused",
	"Provider refused the sign-in": "Refused",
	"Access revoked": "Revoked",
};

export function StatusLine({
	status,
	compact = false,
}: {
	status: AccountStatus;
	compact?: boolean;
}) {
	const { icon: Icon, variant } = statusStyle[status.kind];
	return (
		<Badge
			data-account-status={status.kind}
			variant={variant}
			className={
				compact
					? "shrink-0 gap-1 max-sm:px-1.5"
					: "max-w-full gap-1 whitespace-normal text-left"
			}
			title={status.kind === "unchecked" ? status.reason : status.label}
		>
			<Icon
				aria-hidden
				className={
					compact ? "hidden size-3.5 shrink-0 sm:block" : "size-3.5 shrink-0"
				}
			/>
			{compact ? (
				<>
					<span className="hidden sm:inline">{status.label}</span>
					<span className="type-tedix-caption sm:hidden">
						{compactStatusLabels[status.label] ?? status.label}
					</span>
				</>
			) : (
				<span>{status.label}</span>
			)}
		</Badge>
	);
}
