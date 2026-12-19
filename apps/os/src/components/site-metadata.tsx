import type { UseQueryResult } from "@tanstack/react-query";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import { Link } from "@/components/kumo/link";
import { DetailFact, DetailFacts } from "@/components/kumo/page-shell";
import type { osApi } from "@/lib/api";
import { absoluteTime, normalizeD1Timestamp } from "@/lib/time";

type Site = Awaited<ReturnType<typeof osApi.sites.list>>["sites"][number];
export type SiteHistory = UseQueryResult<
	Awaited<ReturnType<typeof osApi.sites.getRecoveryManifest>>
>;

export function VersionTime({ date }: { date: string }) {
	const timestamp = normalizeD1Timestamp(date);
	return <time dateTime={timestamp}>{absoluteTime(timestamp)}</time>;
}

export function SiteAddress({ url, host }: { url?: URL | null; host: string }) {
	return url ? (
		<Link
			href={url.href}
			target="_blank"
			rel="noreferrer"
			variant="record"
			className="break-all"
		>
			{host}
		</Link>
	) : (
		<span className="break-all">{host}</span>
	);
}

export function SiteSummary({
	site,
	siteUrl,
	siteHost,
	publication,
}: {
	site: Site;
	siteUrl: URL | null;
	siteHost: string;
	publication?: string;
}) {
	return (
		<DetailFacts>
			<DetailFact label="Address">
				<SiteAddress url={siteUrl} host={siteHost} />
				{site.type === "docs" && site.activeRevisionId ? (
					<ClipboardText
						size="sm"
						text={site.url}
						className="mt-1 min-w-0 max-w-full"
					/>
				) : null}
			</DetailFact>
			<DetailFact
				label={site.status === "active" ? "Publication" : "Last live"}
			>
				{site.activeRevisionId ? (
					publication ? (
						<>
							Published <VersionTime date={publication} />
						</>
					) : site.type === "cms" && /^\d+$/.test(site.activeRevisionId) ? (
						`Version ${site.activeRevisionId}`
					) : (
						"Published version"
					)
				) : (
					"Not published yet"
				)}
			</DetailFact>
		</DetailFacts>
	);
}
