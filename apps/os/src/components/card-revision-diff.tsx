import { cardRevisionDiff } from "@/lib/card-revision-diff";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Surface } from "@/components/kumo/surface";
import type { CardRevisionsState } from "@/components/use-card-revisions";

export function CardRevisionDiff({
	state,
	disabled,
}: {
	state: CardRevisionsState;
	disabled: boolean;
}) {
	const {
		previous,
		current,
		reviewed,
		showClean,
		setShowClean,
		hunks,
		keptHunks,
		revising,
		keep,
		restore,
	} = state;
	return (
		<>
			{previous && current && reviewed && (
				<Collapsible>
					<CollapsibleDefaultTrigger className="group/disclosure w-full">
						What changed
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent keepMounted>
						{reviewed.summary && <p className="py-2">{reviewed.summary}</p>}
						<Button
							variant="ghost"
							size="sm"
							onClick={() => setShowClean(!showClean)}
						>
							{showClean ? "Show changes" : "Show clean"}
						</Button>
						<div
							className="whitespace-pre-wrap break-words"
							aria-label="Revision diff"
						>
							{showClean
								? current.body
								: hunks.map((hunk) =>
										hunk.unchanged ? (
											<span key={hunk.index}>{hunk.replacement}</span>
										) : (
											<Surface
												render={<span />}
												key={hunk.index}
												className="block p-3"
											>
												{keptHunks.some((kept) => kept.index === hunk.index) ? (
													<span>
														{hunk.original}
														<span className="type-tedix-caption text-kumo-subtle">
															{" "}
															(Original kept)
														</span>
													</span>
												) : (
													<>
														{cardRevisionDiff(
															hunk.original,
															hunk.replacement,
														).map(([kind, text], index) =>
															kind < 0 ? (
																<del
																	key={index}
																	className="px-1 text-kumo-subtle"
																>
																	{text}
																</del>
															) : kind > 0 ? (
																<ins
																	key={index}
																	className="rounded bg-kumo-tint px-1 font-medium no-underline"
																>
																	{text}
																</ins>
															) : (
																<span key={index}>{text}</span>
															),
														)}
														{hunk.canKeep !== false &&
															(!current.proposal || previous.proposal) && (
																<Button
																	variant="ghost"
																	size="xs"
																	aria-label={`Keep original change ${hunk.index + 1}`}
																	disabled={
																		disabled ||
																		revising ||
																		keep.isPending ||
																		restore.isPending
																	}
																	onClick={() => keep.mutate(hunk.index)}
																>
																	Keep original
																</Button>
															)}
													</>
												)}
											</Surface>
										),
									)}
						</div>
						{reviewed.anchors?.length ? (
							<ol className="grid gap-2 pt-3" aria-label="Comment results">
								{reviewed.anchors.map((anchor, index) => {
									const resolution = reviewed.anchorsResolved?.find(
										(item) => item.index === index,
									);
									return (
										<li
											key={index}
											className={
												resolution?.status === "done"
													? "text-kumo-subtle"
													: "text-kumo-default"
											}
										>
											{index + 1}. {anchor.chip ?? anchor.note} —{" "}
											{resolution?.status === "done"
												? "Done"
												: resolution?.status === "kept"
													? "Kept"
													: "Still open"}
											{resolution?.note ? `: ${resolution.note}` : ""}
										</li>
									);
								})}
							</ol>
						) : null}
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
		</>
	);
}

export function CardRevisionComparison({
	state,
}: {
	state: CardRevisionsState;
}) {
	const {
		left,
		right,
		revisions,
		current,
		setCompareBefore,
		setCompareAfter,
		comparison,
	} = state;
	return (
		<>
			{left && right && (
				<div className="grid min-w-0 gap-3 pt-3">
					<div className="grid grid-cols-2 gap-2">
						<Label className="grid min-w-0 gap-2 type-tedix-control">
							From version
							<Input
								type="number"
								min={revisions[0]!.revision}
								max={current!.revision}
								value={left.revision}
								aria-label="Compare from version"
								onChange={(event) =>
									setCompareBefore(Number(event.target.value))
								}
							/>
						</Label>
						<Label className="grid min-w-0 gap-2 type-tedix-control">
							To version
							<Input
								type="number"
								min={revisions[0]!.revision}
								max={current!.revision}
								value={right.revision}
								aria-label="Compare to version"
								onChange={(event) =>
									setCompareAfter(Number(event.target.value))
								}
							/>
						</Label>
					</div>
					<div
						className="grid min-w-0 gap-3 sm:grid-cols-2"
						aria-label="Version comparison"
					>
						<Surface className="min-w-0 p-3">
							<h4 className="type-tedix-control mb-3">
								Version {left.revision}
							</h4>
							<p className="whitespace-pre-wrap break-words">
								{comparison
									.filter(([kind]) => kind <= 0)
									.map(([kind, text], index) =>
										kind < 0 ? (
											<del key={index} className="text-kumo-subtle">
												{text}
											</del>
										) : (
											<span key={index}>{text}</span>
										),
									)}
							</p>
						</Surface>
						<Surface className="min-w-0 p-3">
							<h4 className="type-tedix-control mb-3">
								Version {right.revision}
							</h4>
							<p className="whitespace-pre-wrap break-words">
								{comparison
									.filter(([kind]) => kind >= 0)
									.map(([kind, text], index) =>
										kind > 0 ? (
											<ins
												key={index}
												className="rounded bg-kumo-tint font-medium no-underline"
											>
												{text}
											</ins>
										) : (
											<span key={index}>{text}</span>
										),
									)}
							</p>
						</Surface>
					</div>
				</div>
			)}
		</>
	);
}
