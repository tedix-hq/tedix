import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { SectionCollection } from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import {
	PROJECTION_FAILURE_FALLBACK,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import { sentenceCase } from "@/lib/format";
import { workEvidencePreviewQueryOptions } from "@/lib/query-options/work";
import { OS_COPY } from "@/shared/os-copy";
import { EvidenceReference } from "./work-evidence-reference";

type WorkEvidenceLedgerRow = {
	id: string;
	uri: string;
	label: string | null;
	kind: string;
	claimKey: string;
	disposition: string;
	reference?: {
		kind: string;
		status: string;
		reason?: string | null;
		bundleDigestKind?: string | null;
	};
};

/** Supporting records submitted for this Work, with their review state. */
export function WorkEvidenceLedger({
	workItemId,
	evidence,
	error,
	onRetry,
	retrying,
	controls,
}: {
	workItemId: string;
	evidence: WorkEvidenceLedgerRow[];
	error?: unknown;
	onRetry?: () => unknown;
	retrying?: boolean;
	controls?: ReactNode;
}) {
	return (
		<SectionCollection
			title={`Supporting records (${evidence.length})`}
			description="Saved records may still need to be reviewed."
			empty="No supporting records submitted yet."
			footer={controls}
		>
			{error ? (
				<li>
					<WorkReadFailure
						fallback={PROJECTION_FAILURE_FALLBACK}
						title="Supporting records unavailable"
						error={error}
						onRetry={onRetry}
						retrying={retrying}
					/>
				</li>
			) : evidence.length ? (
				evidence.map((record) => (
					<li className="grid min-w-0 gap-2" key={record.id}>
						<div className="flex min-w-0 items-start justify-between gap-3">
							<div className="grid min-w-0 flex-1 justify-items-start gap-1">
								<EvidenceReference
									uri={record.uri}
									label={record.label ?? sentenceCase(record.kind)}
									compact
								/>
								<Text role="label" tone="secondary">
									{sentenceCase(record.claimKey)}
								</Text>
								<EvidenceTrustBadge
									reference={
										record.reference ?? {
											kind: "unsupported",
											status: "unavailable",
										}
									}
								/>
							</div>
							<Badge variant={evidenceDispositionVariant(record.disposition)}>
								{sentenceCase(record.disposition)}
							</Badge>
						</div>
						{record.reference ? (
							<EvidencePreview workItemId={workItemId} evidenceId={record.id} />
						) : null}
					</li>
				))
			) : undefined}
		</SectionCollection>
	);
}

function evidenceTrustLabel(reference: {
	kind: string;
	status: string;
	bundleDigestKind?: string | null;
}) {
	if (reference.kind === "external_https") return "Unverified external";
	if (reference.status === "unverified_legacy") return "Unverified legacy";
	if (reference.status !== "available") return "Source access unavailable";
	if (reference.kind === "output_revision") return "Exact output revision";
	if (reference.bundleDigestKind === "manifest")
		return "Saved artifact · manifest digest";
	return "Saved artifact";
}

function EvidenceTrustBadge({
	reference,
}: {
	reference: { kind: string; status: string; bundleDigestKind?: string | null };
}) {
	return (
		<Badge variant={reference.status === "available" ? "success" : "outline"}>
			{evidenceTrustLabel(reference)}
		</Badge>
	);
}

function EvidencePreview({
	workItemId,
	evidenceId,
}: {
	workItemId: string;
	evidenceId: string;
}) {
	const preview = useQuery({
		...workEvidencePreviewQueryOptions(workItemId, evidenceId),
		enabled: false,
	});
	return (
		<div className="grid justify-items-start gap-2 [&>:not(button)]:w-full">
			<Button
				size="sm"
				variant="secondary"
				onClick={() => void preview.refetch()}
				disabled={preview.isFetching}
			>
				{preview.isFetching ? "Loading preview…" : "Preview record"}
			</Button>
			<EvidencePreviewResult
				failed={preview.isError}
				preview={preview.data}
				error={preview.error}
				onRetry={() => preview.refetch({ cancelRefetch: false })}
				retrying={preview.isFetching}
			/>
		</div>
	);
}

function EvidencePreviewResult({
	error,
	onRetry,
	retrying,
	failed,
	preview,
}: {
	failed: boolean;
	error?: unknown;
	onRetry?: () => unknown;
	retrying?: boolean;
	preview:
		| {
				status: "available";
				text: string;
				truncated: boolean;
				imageDataUrl?: string;
		  }
		| { status: "external" }
		| { status: "unavailable" }
		| undefined;
}) {
	if (failed) {
		return (
			<LoadError
				title="Preview request failed"
				error={error}
				help="Tedix could not load this preview. Retry without changing the record."
				onRetry={onRetry}
				retrying={retrying}
			/>
		);
	}
	return preview?.status === "available" ? (
		<>
			<Surface className="max-h-64 overflow-auto p-3">
				{preview.imageDataUrl ? (
					<img
						src={preview.imageDataUrl}
						alt={OS_COPY.feed.evidencePreview}
						className="max-w-full"
					/>
				) : (
					<Text
						as="pre"
						role="body"
						className="whitespace-pre-wrap break-words"
					>
						{preview.text}
					</Text>
				)}
			</Surface>
			{preview.truncated ? (
				<Text role="label" tone="secondary">
					Preview truncated at 50 KiB. Open the source for the complete record.
				</Text>
			) : null}
		</>
	) : preview?.status === "external" ? (
		<Alert>
			<AlertTitle>Unverified external record</AlertTitle>
			<AlertDescription>
				Open the external source to inspect it. Tedix has not verified its
				bytes.
			</AlertDescription>
		</Alert>
	) : preview?.status === "unavailable" ? (
		<Alert variant="destructive">
			<AlertTitle>Preview unavailable</AlertTitle>
			<AlertDescription>
				Source access is unavailable or the record can still change.
			</AlertDescription>
		</Alert>
	) : null;
}

function evidenceDispositionVariant(disposition: string) {
	if (disposition === "accepted") return "success" as const;
	if (disposition === "rejected") return "error" as const;
	if (disposition === "superseded") return "outline" as const;
	return "warning" as const;
}
