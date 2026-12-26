import { ClipboardText } from "@/components/kumo/clipboard-text";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { cn } from "@/lib/utils";

function safeEvidenceHref(uri: string): string | null {
	try {
		const parsed = new URL(uri);
		return parsed.protocol === "https:" ? parsed.href : null;
	} catch {
		return null;
	}
}

export function EvidenceReference({
	uri,
	label,
	className,
	compact = false,
}: {
	uri: string;
	label: string;
	className?: string;
	compact?: boolean;
}) {
	const href = safeEvidenceHref(uri);
	if (href)
		return (
			<Link
				variant="record"
				href={href}
				className={cn("tap-target-y type-tedix-body wrap-anywhere", className)}
			>
				{label}
			</Link>
		);
	return (
		<span
			className={cn("grid gap-0.5 type-tedix-body", className)}
			title={compact ? uri : undefined}
		>
			<span>{label}</span>
			{compact ? (
				<ClipboardText
					size="sm"
					text={compactEvidenceUri(uri)}
					textToCopy={uri}
					className="max-w-full"
				/>
			) : (
				<Text as="code" role="label" tone="secondary" className="break-all">
					{uri}
				</Text>
			)}
		</span>
	);
}

function compactEvidenceUri(uri: string): string {
	if (uri.length <= 52) return uri;
	return `${uri.slice(0, 35)}…${uri.slice(-14)}`;
}
