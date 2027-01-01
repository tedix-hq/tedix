import manifest from "./manifest.json";

export function receiptReviewManifest(trip?: {
	people: string[];
	currency: string;
	minorDigits: number;
}) {
	return trip
		? {
				...manifest,
				description:
					"Split trip costs using receipts and send the saved totals for review.",
				config: {
					...manifest.config,
					settings: { title: "Trip expenses", trip },
				},
				capabilities: [...manifest.capabilities, "work.recommendationReview"],
				operations: [
					...manifest.operations.map((operation) =>
						operation.name === "submit"
							? {
									...operation,
									input: {
										...operation.input,
										properties: {
											...operation.input.properties,
											split: {
												type: "object",
												properties: {
													payer: { type: "string" },
													shares: {
														type: "array",
														items: { type: "string" },
														minItems: 1,
														maxItems: 20,
													},
													rate: {
														type: "string",
														description:
															"Trip currency per original currency unit.",
													},
												},
												required: ["payer", "shares", "rate"],
												additionalProperties: false,
											},
										},
										required: [...(operation.input.required ?? []), "split"],
									},
								}
							: operation,
					),
					{
						name: "correctTrip",
						description:
							"Correct the amount of your own trip receipt and keep the previous amount and reason in its history.",
						effect: "write",
						input: {
							type: "object",
							properties: {
								id: { type: "string", format: "uuid" },
								version: { type: "integer", minimum: 1 },
								amount: { type: "string" },
								reason: { type: "string", maxLength: 400 },
							},
							required: ["id", "version", "amount", "reason"],
							additionalProperties: false,
						},
					},
					{
						name: "prepareTrip",
						description:
							"Prepare the claim and comparison Sheet with receipt version links for the existing recommendation review. Pass all the id/version pairs from list.trip.expenses in order. Save both Outputs in this workspace and request a question from a named human with the existing recommendation review metadata.",
						effect: "write",
						input: {
							type: "object",
							properties: {
								versions: {
									type: "array",
									minItems: 1,
									maxItems: 100,
									items: {
										type: "object",
										properties: {
											id: { type: "string", format: "uuid" },
											version: { type: "integer", minimum: 1 },
										},
										required: ["id", "version"],
										additionalProperties: false,
									},
								},
							},
							required: ["versions"],
							additionalProperties: false,
						},
					},
				],
			}
		: manifest;
}
