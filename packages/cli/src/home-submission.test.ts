import { expect, mock, test } from "bun:test";
import type { AskHomeInput } from "./home-client-home-api";
import { askHomeOnce } from "./home-submission";

test("recovers the matching Home answer without resending the submission", async () => {
	let metadata: AskHomeInput["metadata"];
	const askHome = mock(async (input: AskHomeInput) => {
		metadata = input.metadata;
		throw new Error("connection closed");
	});
	const result = await askHomeOnce({
		content: "hello",
		conversationId: "home:cli:test",
		client: {
			askHome,
			readHomeRunSet: async () => ({
				runs: [
					{ id: "exact-run", status: "running", metadata },
					{
						id: "other-run",
						status: "completed",
						metadata: { clientSubmissionId: "other" },
					},
				],
			}),
			readHomeRun: async (id) => ({
				run: {
					id,
					status: "completed",
					metadata: {
						kernelRoute: {
							routeKind: "answer_in_home",
							answer: "Recovered answer",
						},
					},
				},
			}),
		},
	});

	expect(result).toMatchObject({
		recovered: true,
		summary: { homeRunId: "exact-run", assistantText: "Recovered answer" },
	});
	expect(askHome).toHaveBeenCalledTimes(1);
});
