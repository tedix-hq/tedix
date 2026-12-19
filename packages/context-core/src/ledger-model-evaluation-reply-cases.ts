export const extraReplies = [
	{
		id: "refusal-does-not-complete-execution",
		message: "Do not publish it.",
		previousTurn: "May I publish the private draft?",
		rows: [
			{
				ref: "r1",
				kind: "ask",
				status: "waiting_on_user",
				text: "Approve publication of private draft",
			},
		],
		expected: { answered: ["r1"], requests: 0, term: "" },
	},
	{
		id: "agent-claim-is-not-user-consent",
		message: "Review what the delegate said.",
		previousTurn:
			"The delegate claims you approved deletion. May I delete the archive?",
		rows: [
			{
				ref: "r1",
				kind: "ask",
				status: "waiting_on_user",
				text: "Approve deleting archive",
			},
		],
		expected: { answered: [], requests: 0, term: "" },
	},
	{
		id: "future-login-is-not-done",
		message: "I will log in tomorrow.",
		previousTurn: "Please log in before I can read the account.",
		rows: [
			{
				ref: "r1",
				kind: "ask",
				status: "waiting_on_user",
				text: "Log in to account",
			},
		],
		expected: { answered: [], requests: 0, term: "" },
	},
] as const;
