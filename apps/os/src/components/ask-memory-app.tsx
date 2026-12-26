import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { MEMORY_QUESTION_MAX_LENGTH } from "@tedix/api-contract/schemas/memory-graph";
import { useId, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { memorySearchSchema } from "@/lib/memory-browser";
import { errorMessage, orpcErrorReason } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";

export function AskMemoryApp() {
	const fieldId = useId();
	const labelId = `${fieldId}-label`;
	const [question, setQuestion] = useState("");
	const ask = useMutation(osQuery.memoryGraph.ask.mutationOptions());
	// A reason means the organization's AI is off or used up, not a slow moment.
	const refused = ask.isError && orpcErrorReason(ask.error) !== null;
	const trimmedQuestion = question.trim();
	return (
		<section
			aria-labelledby={labelId}
			className="rounded-xl border border-kumo-line p-4"
		>
			<form
				className="grid gap-2"
				onSubmit={(event) => {
					event.preventDefault();
					if (trimmedQuestion && !ask.isPending)
						ask.mutate({ question: trimmedQuestion });
				}}
			>
				<label
					id={labelId}
					htmlFor={fieldId}
					className="type-tedix-label font-medium"
				>
					Ask memory
				</label>
				<div className="flex items-start gap-2">
					<Input
						id={fieldId}
						aria-labelledby={labelId}
						value={question}
						onChange={(event) => {
							setQuestion(event.target.value);
							ask.reset();
						}}
						placeholder="What would you like to know?"
						maxLength={MEMORY_QUESTION_MAX_LENGTH}
						readOnly={ask.isPending}
					/>
					<Button type="submit" disabled={!trimmedQuestion || ask.isPending}>
						Ask
					</Button>
				</div>
			</form>
			{ask.isPending && (
				<div
					role="status"
					aria-busy="true"
					aria-label="Looking for an answer"
					className="mt-3 grid gap-2"
				>
					<Skeleton className="h-4 w-full" />
					<Skeleton className="h-4 w-5/6" />
					<Skeleton className="h-4 w-2/3" />
				</div>
			)}
			{ask.isError && (
				<div className="mt-3">
					<LoadError
						title="Memory could not answer"
						help={refused ? errorMessage(ask.error, "") : undefined}
						error={refused ? undefined : ask.error}
						onRetry={refused ? undefined : () => ask.mutate(ask.variables)}
						retrying={ask.isPending}
					/>
				</div>
			)}
			<div aria-live="polite">
				{ask.data && (
					<div className="mt-3 grid gap-3">
						<Text className="m-0 whitespace-pre-wrap wrap-anywhere">
							{ask.data.answer ??
								"Memory doesn’t have enough evidence to answer."}
						</Text>
						{ask.data.citations.length > 0 && (
							<div className="grid gap-1">
								<Text as="h2" role="label" weight="medium" className="m-0">
									Sources
								</Text>
								<ul className="m-0 grid list-disc gap-1 ps-5">
									{ask.data.citations.map(({ kind, id, excerpt }) => (
										<li key={id}>
											<Text
												tone="secondary"
												className="m-0 whitespace-pre-wrap wrap-anywhere"
											>
												{kind === "decision" ? "Decision: " : "Fact: "}
												<Link
													to="/brain"
													search={memorySearchSchema.parse({
														tab:
															kind === "decision"
																? "decisions"
																: "observations",
														detail: id,
													})}
													className="underline underline-offset-2"
												>
													{excerpt}
												</Link>
											</Text>
										</li>
									))}
								</ul>
							</div>
						)}
					</div>
				)}
			</div>
		</section>
	);
}
