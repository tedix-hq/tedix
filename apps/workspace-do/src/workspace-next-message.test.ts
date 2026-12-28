import { expect, mock, spyOn, test } from "bun:test";
import * as defaults from "./member-agent-defaults";
import { createNextMessageSuggester } from "./workspace-next-message";

test("a person who turned suggestions off causes no model call", async () => {
	const preferences = spyOn(defaults, "memberPreferences");
	try {
		const titleModelFor = mock(async () => null);
		const suggest = createNextMessageSuggester({
			env: {} as never,
			ctx: {} as never,
			store: {
				exec: () => [{ turn_id: "t1" }] as never,
				get: mock(),
				put: mock(),
			},
			titleModelFor,
		});
		const run = () =>
			suggest(
				{ organizationId: "o", workspaceId: "w" },
				{ conversationId: "c", turnId: "t1" } as never,
				"user",
			);

		preferences.mockResolvedValue({ value: { suggestNextMessage: false } });
		await run();
		expect(titleModelFor).not.toHaveBeenCalled();
		preferences.mockResolvedValue({ value: {} });
		await run();
		expect(titleModelFor).toHaveBeenCalledTimes(1);
	} finally {
		preferences.mockRestore();
	}
});
