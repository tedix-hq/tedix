import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	type RemovalCheck,
	type RemovalCheckInput,
	RemovalCheckKindSchema,
	RemovalCheckStatusSchema,
} from "@tedix/api-contract/schemas/member-removal";
import { useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Collection } from "@/components/kumo/page";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime } from "@/lib/time";

const checks = {
	files: {
		label: "New owner can open the files",
		hint: "Name the recipient, which files they opened, and where the result was recorded.",
	},
	schedule: {
		label: "Next scheduled run",
		hint: "Give the first due run’s receipt, outcome, and whose authority it used. For an intentional pause, give the pause record.",
	},
	links: {
		label: "Share link audience and role",
		hint: "Compare the intended audience and role before and after removal. Name any deliberately revoked links and give the revocation record. Leave out private link keys.",
	},
	connection: {
		label: "Replacement connections",
		hint: "Name the replacement account and a read-only operation that worked. If a personal account still needs replacing, name the connection and the source of that finding.",
	},
	departedAccess: {
		label: "Departed member’s access",
		hint: "Name the departed test identity and the organization, files, links, or connections it tried to access. Give the denial or describe any access it still had.",
	},
} satisfies Record<RemovalCheckInput["check"], { label: string; hint: string }>;

const labels = {
	passed: "Passed",
	failed: "Failed",
	intentionallyStopped: "Intentionally stopped",
	replacementNeeded: "Replacement needed",
	unchecked: "Not checked",
} satisfies Record<RemovalCheckInput["status"], string>;

export function MemberRemovalChecksApp({
	organizationId,
	removalId,
}: {
	organizationId: string;
	removalId: string;
}) {
	const queryClient = useQueryClient();
	const target = { organizationId, removalId };
	const query = osQuery.members.getRemoval.queryOptions({ input: target });
	const { data } = useQuery(query);
	const [editing, setEditing] = useState<RemovalCheckInput["check"] | null>(
		null,
	);
	const [status, setStatus] = useState<RemovalCheckInput["status"] | null>(
		null,
	);
	const [source, setSource] = useState("");
	const save = useMutation(
		osQuery.members.recordRemovalCheck.mutationOptions({
			onSuccess: (saved) => {
				queryClient.setQueryData(
					query.queryKey,
					(current) =>
						current && {
							...current,
							checks: [
								...(current.checks ?? []).filter(
									(row) => row.check !== saved.check,
								),
								saved,
							],
						},
				);
				setEditing(null);
			},
		}),
	);

	function edit(check: RemovalCheckInput["check"], saved?: RemovalCheck) {
		save.reset();
		setStatus(saved?.status ?? null);
		setSource(saved?.source ?? "");
		setEditing(check);
	}

	if (!data) return null;
	return (
		<section className="space-y-2">
			<Text as="h3" role="section">
				Follow-up checks
			</Text>
			<Text role="body" tone="secondary">
				Record what was observed after removal. Leave checks without evidence
				open.
			</Text>
			<Collection appearance="inline" aria-label="Follow-up checks">
				{RemovalCheckKindSchema.options.map((check) => {
					const saved = data.checks?.find((row) => row.check === check);
					const { label, hint } = checks[check];
					return (
						<li className="min-w-0 space-y-2 py-3 wrap-anywhere" key={check}>
							<div className="flex flex-wrap items-start justify-between gap-2">
								<Text as="h4" role="body" weight="medium">
									{label}
								</Text>
								<Badge variant="secondary">
									{labels[saved?.status ?? "unchecked"]}
								</Badge>
							</div>
							{saved ? (
								<>
									<Text role="body" className="whitespace-pre-wrap">
										{saved.source}
									</Text>
									<Text role="caption" tone="secondary">
										Recorded by {saved.recordedBy} ·{" "}
										{absoluteTime(saved.recordedAt)}
									</Text>
								</>
							) : (
								<Text role="caption" tone="secondary">
									No source recorded.
								</Text>
							)}
							{editing === check ? (
								<form
									className="grid gap-2"
									onSubmit={(event) => {
										event.preventDefault();
										if (status && source.trim() && !save.isPending)
											save.mutate({
												...target,
												result: { check, status, source },
											});
									}}
								>
									<KumoSelect
										label="Result"
										value={status}
										onValueChange={setStatus}
										disabled={save.isPending}
										items={RemovalCheckStatusSchema.options
											.filter((option) => {
												if (option === "replacementNeeded")
													return check === "connection";
												if (option === "intentionallyStopped")
													return (
														check === "schedule" ||
														check === "links" ||
														check === "connection"
													);
												return true;
											})
											.map((value) => ({ value, label: labels[value] }))}
									/>
									<Textarea
										label="Source and observation"
										description={hint}
										maxLength={1500}
										required
										disabled={save.isPending}
										value={source}
										onChange={(event) => setSource(event.target.value)}
									/>
									{save.isError && (
										<Text role="body" aria-live="polite">
											Could not save the check. Try again.
										</Text>
									)}
									<div className="flex flex-wrap gap-2">
										<Button
											size="sm"
											type="submit"
											disabled={!status || !source.trim() || save.isPending}
										>
											Save check
										</Button>
										<Button
											size="sm"
											type="button"
											variant="outline"
											disabled={save.isPending}
											onClick={() => setEditing(null)}
										>
											Cancel
										</Button>
									</div>
								</form>
							) : (
								<Button
									type="button"
									size="sm"
									variant="outline"
									disabled={save.isPending}
									aria-label={`${saved ? "Edit" : "Record"} check for ${label}`}
									onClick={() => edit(check, saved)}
								>
									{saved ? "Edit result" : "Record result"}
								</Button>
							)}
						</li>
					);
				})}
			</Collection>
		</section>
	);
}
