import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { LoadError } from "@/components/kumo/alert";
import { PageSection, SectionTitle } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage, orpcErrorCode } from "@/lib/orpc-error";
import { parseSiteUrl } from "@/lib/site-url";

const STATUS_BADGE = {
	pass: "success",
	fail: "error",
	neutral: "secondary",
} as const;

const STATUS_LABEL = { pass: "Pass", fail: "Fail", neutral: "Not applicable" };

/** Shows how ready a site is for AI agents: a hostname scan and a brand-mention check. */
export function SiteAgentReadiness({
	siteId,
	url,
	brand,
}: {
	siteId: string;
	url: string;
	brand: string;
}) {
	const siteUrl = parseSiteUrl(url);
	const [open, setOpen] = useState<string>();
	const scan = useMutation({
		mutationFn: () => osApi.aeo.scanHostname({ siteId, profile: "all" }),
	});
	const needsPublication = orpcErrorCode(scan.error) === "PRECONDITION_FAILED";
	const mention = useMutation({
		mutationFn: () => osApi.aeo.measureCitationRate({ targetBrand: brand }),
	});
	return (
		<PageSection>
			<SectionTitle>Agent readiness</SectionTitle>
			<Text role="body" tone="secondary">
				{siteUrl
					? `Fetches ${siteUrl.host} the way an AI agent would and lists what passes and fails.`
					: `Scanning ${url} requires a site URL that starts with http:// or https://.`}
			</Text>
			{siteUrl ? (
				<div>
					<Button onClick={() => scan.mutate()} disabled={scan.isPending}>
						{scan.isPending
							? "Scanning…"
							: scan.data
								? "Scan again"
								: "Run scan"}
					</Button>
				</div>
			) : null}
			{scan.isError ? (
				<LoadError
					title="Scan failed"
					error={scan.error}
					help={needsPublication ? errorMessage(scan.error) : undefined}
					retrying={scan.isPending}
					onRetry={needsPublication ? undefined : () => scan.mutate()}
				/>
			) : null}
			{scan.data ? (
				<>
					<Text role="body">
						{scan.data.hostname}: {scan.data.summary.pass} passed,{" "}
						{scan.data.summary.fail} failed, {scan.data.summary.neutral} not
						applicable
					</Text>
					<ul className="flex flex-col divide-y divide-kumo-hairline">
						{scan.data.checks.map((check) => (
							<li key={check.key} className="flex flex-col gap-1 py-2">
								<div className="flex flex-wrap items-center gap-2">
									<Badge variant={STATUS_BADGE[check.status]}>
										{STATUS_LABEL[check.status]}
									</Badge>
									<Text role="body">{check.key.replace(/[_-]/g, " ")}</Text>
									<Button
										variant="ghost"
										size="sm"
										onClick={() =>
											setOpen(open === check.key ? undefined : check.key)
										}
									>
										{open === check.key ? "Hide evidence" : "Show evidence"}
									</Button>
								</div>
								<Text role="body" tone="secondary">
									{check.detail}
								</Text>
								{open === check.key ? (
									<pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-kumo-tint p-2 type-tedix-body">
										{`${check.evidence.request.method} ${check.evidence.request.url}\n→ ${check.evidence.response.status} ${check.evidence.response.url}\n\n${check.evidence.response.bodySnippet}`}
									</pre>
								) : null}
							</li>
						))}
					</ul>
				</>
			) : null}
			<SectionTitle className="mt-5">Brand mention</SectionTitle>
			<Text role="body" tone="secondary">
				Asks a live AI model category questions and checks whether it names “
				{brand}”. This calls a model, so it runs only when you ask.
			</Text>
			<div>
				<Button
					variant="outline"
					onClick={() => mention.mutate()}
					disabled={mention.isPending}
				>
					{mention.isPending ? "Asking…" : "Check brand mention"}
				</Button>
			</div>
			{mention.isError ? (
				<Text role="body" tone="secondary">
					{errorMessage(
						mention.error,
						"Could not run the brand-mention check.",
					)}
				</Text>
			) : null}
			{mention.data ? (
				<>
					<Text role="body">
						Mentioned in {Math.round(mention.data.summary.citationRate * 100)}%
						of {mention.data.summary.totalQueries} queries ({mention.data.model}
						)
					</Text>
					<ul className="flex flex-col divide-y divide-kumo-hairline">
						{mention.data.results.map((result) => (
							<li key={result.query} className="flex flex-col gap-1 py-2">
								<div className="flex flex-wrap items-center gap-2">
									<Badge variant={result.mentioned ? "success" : "error"}>
										{result.mentioned ? "Mentioned" : "Not mentioned"}
									</Badge>
									<Text role="body">{result.query}</Text>
								</div>
								<Text role="body" tone="secondary" className="line-clamp-3">
									{result.responseText}
								</Text>
							</li>
						))}
					</ul>
				</>
			) : null}
		</PageSection>
	);
}
