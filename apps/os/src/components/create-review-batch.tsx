import { KumoSelect } from "@/components/kumo/select";
import { useEffect, useState } from "react";
import {
	OsReviewCardSchema,
	type OsReviewCard,
} from "@tedix/api-contract/schemas/os-share-reviews";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Surface } from "@/components/kumo/surface";
import { Textarea } from "@/components/kumo/textarea";
import { errorMessage } from "@/lib/orpc-error";
import { everyPage } from "@/lib/query-options/workspaces";
const blank = (): OsReviewCard => ({
	id: crypto.randomUUID(),
	title: "",
	url: "",
	relevance: "",
	draft: "",
	effort: "medium",
	checks: [],
	evidence: [],
});
/**
 * The owner's form for one review round. Human owner approval is enforced by
 * the API; no implicit sharing of workbook rows. The share popover explains
 * the feature and holds this form behind its own disclosure.
 */
export function CreateReviewBatch({
	shareId,
	gadgetId,
}: {
	shareId: string;
	gadgetId: string;
}) {
	const [sources, setSources] = useState<Array<{ id: string; title: string }>>(
		[],
	);
	const [sourceId, setSourceId] = useState("");
	const [title, setTitle] = useState("Items to review");
	const [cards, setCards] = useState<OsReviewCard[]>(() => [blank()]);
	const [rawChecks, setRawChecks] = useState<Record<string, string>>({});
	const [rawEvidence, setRawEvidence] = useState<Record<string, string>>({});
	const [status, setStatus] = useState("");
	const [busy, setBusy] = useState(false);
	const [done, setDone] = useState(false);
	useEffect(() => {
		let alive = true;
		import("@/lib/api")
			.then(async ({ osApi }) => {
				const workspaceId = window.location.pathname.match(
					/\/workspace\/([0-9a-f-]{36})/i,
				)?.[1];
				if (!workspaceId)
					throw new Error("Open the app in its workspace to send a review.");
				const detail = await osApi.osWorkspaces.gadgets.get({
					workspaceId,
					gadgetId,
				});
				const input = {
					workspaceId: detail.gadget.workspaceId,
					status: "active" as const,
					limit: 100,
				};
				const { list } = osApi.osWorkspaces.outputs;
				return everyPage(await list(input), (offset) =>
					list({ ...input, offset }),
				);
			})
			.then(
				(result) => {
					if (alive) setSources(result.items);
				},
				() => {
					if (alive)
						setStatus("Could not load your documents. Check your access.");
				},
			);
		return () => {
			alive = false;
		};
	}, [gadgetId]);
	function change(index: number, patch: Partial<OsReviewCard>) {
		setCards((current) =>
			current.map((card, i) => (i === index ? { ...card, ...patch } : card)),
		);
	}
	async function approve() {
		setBusy(true);
		setStatus("");
		try {
			const parsed = cards.map((card) =>
				OsReviewCardSchema.parse({
					...card,
					checks: (rawChecks[card.id] ?? "")
						.split("\n")
						.map((value) => value.trim())
						.filter(Boolean),
					evidence: (rawEvidence[card.id] ?? "")
						.split("\n")
						.filter((value) => value.trim())
						.map((line) => {
							const [label, ...parts] = line.split("|");
							return {
								label: (label ?? "").trim(),
								url: parts.join("|").trim(),
							};
						}),
				}),
			);
			const { osApi } = await import("@/lib/api");
			const source = await osApi.osWorkspaces.outputs.get({
				outputId: sourceId,
			});
			await osApi.osShares.reviews.create({
				shareId,
				sourceOutputId: sourceId,
				sourceRevisionId: source.currentRevision.id,
				title,
				cards: parsed,
			});
			setDone(true);
			setStatus(
				"Sent. People who open the link now see these items. Earlier answers are kept, and later edits to your document do not change what they see.",
			);
		} catch (error) {
			setStatus(
				errorMessage(error, "Could not send the items for review. Try again."),
			);
		} finally {
			setBusy(false);
		}
	}
	return (
		<div className="grid gap-3">
			{!done && (
				<div className="grid gap-3">
					<KumoSelect
						label="Items come from"
						placeholder="Choose a document"
						value={sourceId || null}
						items={sources.map((source) => ({
							value: source.id,
							label: source.title,
						}))}
						onValueChange={(value) => setSourceId(value ?? "")}
					/>
					<Label className="grid gap-1.5 type-tedix-label">
						Name of this review
						<Input
							value={title}
							onChange={(e) => setTitle(e.target.value)}
							maxLength={240}
						/>
					</Label>
					{cards.map((card, index) => (
						<Surface
							render={<fieldset />}
							key={card.id}
							className="grid gap-2 p-3"
						>
							<legend className="px-1 type-tedix-label">
								Item {index + 1}
							</legend>
							<Input
								aria-label={`Item ${index + 1} title`}
								placeholder="What it is"
								value={card.title}
								onChange={(e) => change(index, { title: e.target.value })}
							/>
							<Input
								aria-label={`Item ${index + 1} link`}
								placeholder="Link to it (https://…)"
								value={card.url}
								onChange={(e) => change(index, { url: e.target.value })}
							/>
							<Textarea
								aria-label={`Item ${index + 1} why it matters`}
								placeholder="Why it matters"
								value={card.relevance}
								onChange={(e) => change(index, { relevance: e.target.value })}
							/>
							<Textarea
								aria-label={`Item ${index + 1} suggested reply`}
								placeholder="Suggested reply (optional)"
								value={card.draft}
								onChange={(e) => change(index, { draft: e.target.value })}
							/>
							<Label className="grid gap-1.5 type-tedix-label">
								How much work
								<KumoSelect
									aria-label={`Item ${index + 1} how much work`}
									value={card.effort}
									items={{ low: "Low", medium: "Medium", high: "High" }}
									onValueChange={(value) =>
										value &&
										change(index, { effort: value as OsReviewCard["effort"] })
									}
								/>
							</Label>
							<Textarea
								aria-label={`Item ${index + 1} still to check`}
								placeholder="Still to check (optional, one per line)"
								value={rawChecks[card.id] ?? ""}
								onChange={(e) =>
									setRawChecks((current) => ({
										...current,
										[card.id]: e.target.value,
									}))
								}
							/>
							<Textarea
								aria-label={`Item ${index + 1} more sources`}
								placeholder="More sources (optional): name | https://…, one per line"
								value={rawEvidence[card.id] ?? ""}
								onChange={(e) =>
									setRawEvidence((current) => ({
										...current,
										[card.id]: e.target.value,
									}))
								}
							/>
							{cards.length > 1 && (
								<Button
									variant="ghost"
									onClick={() =>
										setCards((current) => current.filter((_, i) => i !== index))
									}
								>
									Remove item
								</Button>
							)}
						</Surface>
					))}
					<Button
						variant="secondary"
						disabled={cards.length >= 50}
						onClick={() => setCards((current) => [...current, blank()])}
					>
						Add another item
					</Button>
					<Button
						disabled={busy || !sourceId || !title.trim()}
						onClick={() => void approve()}
					>
						{busy ? "Sending…" : "Send for review"}
					</Button>
				</div>
			)}
			<p
				role="status"
				className="m-0 type-tedix-body text-kumo-subtle empty:hidden"
			>
				{status}
			</p>
		</div>
	);
}
