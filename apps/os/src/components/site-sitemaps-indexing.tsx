import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";

/** URL-prefix property first, then the domain property a DNS TXT record verifies. */
function propertyCandidates(siteUrl: string) {
	const url = new URL(siteUrl);
	return [`${url.origin}/`, `sc-domain:${url.hostname}`];
}

async function firstThatWorks<T>(
	run: (property: string) => Promise<T>,
	siteUrl: string,
) {
	let first: unknown;
	for (const property of propertyCandidates(siteUrl)) {
		try {
			return await run(property);
		} catch (error) {
			first ??= error;
		}
	}
	throw first;
}

/**
 * Sitemaps submitted to Search Console, a Submit action, and a URL box that
 * shows how Google indexes that URL.
 */
export function SiteSitemapsIndexing({
	appId,
	siteUrl,
	canManage,
}: {
	appId: string;
	siteUrl: string;
	canManage: boolean;
}) {
	const queryClient = useQueryClient();
	const [sitemapUrl, setSitemapUrl] = useState(
		() => `${new URL(siteUrl).origin}/sitemap-index.xml`,
	);
	const [inspectUrl, setInspectUrl] = useState(siteUrl);

	const sitemaps = useQuery({
		...osQuery.seo.listSitemaps.queryOptions({ input: { appId } }),
		queryFn: () =>
			firstThatWorks(
				(property) => osApi.seo.listSitemaps({ appId, siteUrl: property }),
				siteUrl,
			),
		retry: false,
	});

	const submit = useMutation({
		mutationFn: () =>
			firstThatWorks(
				(property) =>
					osApi.seo.submitSitemap({ appId, siteUrl: property, sitemapUrl }),
				siteUrl,
			),
		onError: (error) =>
			toast.error("Could not submit the sitemap", {
				description: errorMessage(error),
			}),
		onSuccess: async () => {
			toast.success("Sitemap submitted");
			await queryClient.invalidateQueries({
				queryKey: osQuery.seo.listSitemaps.key(),
			});
		},
	});

	const inspect = useMutation({
		mutationFn: () =>
			firstThatWorks(
				(property) =>
					osApi.seo.getIndexingStatus({
						appId,
						siteUrl: property,
						urlInspect: inspectUrl.trim(),
					}),
				siteUrl,
			),
		onError: (error) =>
			toast.error("Could not check the URL", {
				description: errorMessage(error),
			}),
	});

	const status = inspect.data;
	return (
		<div className="space-y-6">
			<div className="space-y-3">
				<Text as="h3" role="body" className="font-medium">
					Sitemaps
				</Text>
				{sitemaps.isPending ? (
					<ListSkeleton rows={1} />
				) : sitemaps.data ? (
					sitemaps.data.sitemaps.length > 0 ? (
						<ul className="space-y-1">
							{sitemaps.data.sitemaps.map((sitemap) => (
								<li key={sitemap.path}>
									<Text as="p" role="body">
										{sitemap.path}
									</Text>
									<Text role="caption" tone="secondary">
										{sitemap.lastSubmitted
											? `Submitted ${sitemap.lastSubmitted}`
											: "Not submitted yet"}
										{sitemap.isPending ? " · pending" : ""}
										{` · ${sitemap.errors ?? 0} errors, ${sitemap.warnings ?? 0} warnings`}
									</Text>
								</li>
							))}
						</ul>
					) : (
						<Text as="p" role="body">
							No sitemaps submitted yet.
						</Text>
					)
				) : (
					<Text as="p" role="body" tone="secondary">
						Sitemaps appear after the site is verified with Search Console.
						{canManage
							? ` Search Console said: ${errorMessage(sitemaps.error)}`
							: ""}
					</Text>
				)}
				{canManage ? (
					<form
						className="flex flex-wrap gap-2"
						onSubmit={(event) => {
							event.preventDefault();
							submit.mutate();
						}}
					>
						<Input
							aria-label="Sitemap URL"
							value={sitemapUrl}
							onChange={(event) => setSitemapUrl(event.target.value)}
						/>
						<Button type="submit" loading={submit.isPending}>
							Submit
						</Button>
					</form>
				) : null}
			</div>

			<div className="space-y-3">
				<Text as="h3" role="body" className="font-medium">
					Check a URL
				</Text>
				<form
					className="flex flex-wrap gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						if (inspectUrl.trim()) inspect.mutate();
					}}
				>
					<Input
						aria-label="URL to check"
						value={inspectUrl}
						onChange={(event) => setInspectUrl(event.target.value)}
					/>
					<Button type="submit" loading={inspect.isPending}>
						Check
					</Button>
				</form>
				{status ? (
					<dl className="grid grid-cols-1 gap-3 sm:grid-cols-3">
						<Fact
							label="Verdict"
							value={status.indexabilityVerdict ?? "Unknown"}
						/>
						<Fact label="Coverage" value={status.coverageState ?? "Unknown"} />
						<Fact label="Last crawl" value={status.lastCrawled ?? "Never"} />
					</dl>
				) : null}
			</div>
		</div>
	);
}

function Fact({ label, value }: { label: string; value: string }) {
	return (
		<div className="min-w-0">
			<Text role="caption" tone="secondary">
				{label}
			</Text>
			<Text as="p" role="body">
				{value}
			</Text>
		</div>
	);
}
