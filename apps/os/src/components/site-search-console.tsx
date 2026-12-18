import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { formatCount, formatNumber, formatPercent } from "@/lib/format";
import { errorMessage, orpcErrorCode } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { shortDeadline } from "@/lib/time";

type Method = "META" | "DNS_TXT";

const DAY_MS = 24 * 60 * 60 * 1000;

function isoDay(time: number) {
	return new Date(time).toISOString().slice(0, 10);
}

/** URL-prefix property for META, domain property for DNS TXT. */
function propertyUrl(url: URL, method: Method) {
	return method === "DNS_TXT" ? `sc-domain:${url.hostname}` : `${url.origin}/`;
}

function isUnverifiedProperty(error: unknown) {
	const message = errorMessage(error);
	return (
		orpcErrorCode(error) === "FORBIDDEN" &&
		/^GSC API POST \S+\/searchAnalytics\/query failed: 403 /.test(message) &&
		message.includes("User does not have sufficient permission for site ")
	);
}

function Metric({ label, value }: { label: string; value: string }) {
	return (
		<div className="min-w-0">
			<Text role="caption" tone="secondary">
				{label}
			</Text>
			<Text as="p" role="body" className="text-lg font-medium tabular-nums">
				{value}
			</Text>
		</div>
	);
}

/**
 * Search Console panel for a site: show the verification token, verify, then
 * show the last 28 days of clicks, impressions, CTR and position.
 */
export function SiteSearchConsole({
	appId,
	siteUrl,
	canManage,
}: {
	appId: string;
	siteUrl: string;
	canManage: boolean;
}) {
	const url = URL.parse(siteUrl);
	if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
		return (
			<Text as="p" role="body" tone="secondary">
				Search Console needs a site URL that starts with http:// or https://.
			</Text>
		);
	}

	return <SearchConsolePanel appId={appId} url={url} canManage={canManage} />;
}

function SearchConsolePanel({
	appId,
	url,
	canManage,
}: {
	appId: string;
	url: URL;
	canManage: boolean;
}) {
	const queryClient = useQueryClient();
	const [method, setMethod] = useState<Method>("META");
	const range = useMemo(() => {
		const now = Date.now();
		return { startDate: isoDay(now - 28 * DAY_MS), endDate: isoDay(now) };
	}, []);

	// A property is verified when Search Console answers for it. Try the URL
	// prefix first, then the domain property a DNS TXT record verifies.
	const analytics = useQuery({
		...osQuery.seo.querySearchAnalytics.queryOptions({
			input: { appId, siteUrl: propertyUrl(url, "META"), ...range },
		}),
		queryFn: async () => {
			let failure: unknown;
			for (const candidate of ["META", "DNS_TXT"] as const) {
				try {
					return await osApi.seo.querySearchAnalytics({
						appId,
						siteUrl: propertyUrl(url, candidate),
						...range,
					});
				} catch (error) {
					if (failure === undefined || isUnverifiedProperty(failure)) {
						failure = error;
					}
				}
			}
			throw failure;
		},
		retry: false,
	});

	const register = useMutation({
		...osQuery.seo.registerGoogleProperty.mutationOptions(),
		onError: (error) =>
			toast.error("Could not get the verification token", {
				description: errorMessage(error),
			}),
	});
	const verify = useMutation({
		...osQuery.seo.verifyGoogle.mutationOptions(),
		onError: (error) =>
			toast.error("Could not verify the site", {
				description: errorMessage(error),
			}),
		onSuccess: async (result) => {
			if (!result.verified) {
				toast.error("Google could not find the token yet", {
					description: "Check that it is published, then verify again.",
				});
				return;
			}
			toast.success("Site verified with Search Console");
			await queryClient.invalidateQueries({
				queryKey: osQuery.seo.querySearchAnalytics.key(),
			});
		},
	});

	if (analytics.isPending) return <ListSkeleton rows={1} />;

	if (analytics.isError && !isUnverifiedProperty(analytics.error)) {
		return (
			<LoadError
				title="Couldn't load Search Console analytics"
				error={analytics.error}
				retrying={analytics.isFetching}
				onRetry={() => void analytics.refetch()}
			/>
		);
	}

	if (analytics.data) {
		const row = analytics.data.rows[0];
		return (
			<div className="space-y-3">
				<Text as="p" role="body" tone="secondary">
					Last 28 days ({shortDeadline(range.startDate)} –{" "}
					{shortDeadline(range.endDate)}) for {analytics.data.siteUrl}
				</Text>
				{row ? (
					<div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
						<Metric label="Clicks" value={formatCount(row.clicks ?? 0)} />
						<Metric
							label="Impressions"
							value={formatCount(row.impressions ?? 0)}
						/>
						<Metric label="CTR" value={formatPercent(row.ctr ?? 0)} />
						<Metric
							label="Average position"
							value={formatNumber(row.position ?? 0)}
						/>
					</div>
				) : (
					<Text as="p" role="body">
						No searches have shown this site in the last 28 days.
					</Text>
				)}
			</div>
		);
	}

	const token = register.data;
	return (
		<div className="space-y-3">
			<Text as="p" role="body" tone="secondary">
				Connect Google Search Console to see how often this site appears in
				Google and how often people click it.
			</Text>
			{!canManage ? (
				<Text as="p" role="body">
					Ask a settings manager to connect Search Console.
				</Text>
			) : (
				<>
					<div className="flex flex-wrap gap-2">
						<Button
							variant={method === "META" ? "default" : "outline"}
							onClick={() => {
								setMethod("META");
								register.reset();
							}}
						>
							Meta tag
						</Button>
						<Button
							variant={method === "DNS_TXT" ? "default" : "outline"}
							onClick={() => {
								setMethod("DNS_TXT");
								register.reset();
							}}
						>
							DNS TXT record
						</Button>
					</div>
					{token ? (
						<div className="space-y-2">
							<Text as="p" role="body">
								{token.verificationMethod === "DNS_TXT"
									? "Add this TXT record at your DNS provider, then verify."
									: "Add this tag to the head of your home page, then verify."}
							</Text>
							<ClipboardText
								text={
									(token.verificationMethod === "DNS_TXT"
										? token.dnsTxtRecord
										: token.metaTag) ?? token.token
								}
							/>
							<Button
								loading={verify.isPending}
								onClick={() =>
									verify.mutate({
										appId,
										siteUrl: token.siteUrl,
										verificationMethod: token.verificationMethod,
										siteType: token.siteType,
									})
								}
							>
								Verify
							</Button>
						</div>
					) : (
						<Button
							loading={register.isPending}
							onClick={() =>
								register.mutate({
									appId,
									siteUrl: propertyUrl(url, method),
									verificationMethod: method,
								})
							}
						>
							Show verification token
						</Button>
					)}
				</>
			)}
		</div>
	);
}
