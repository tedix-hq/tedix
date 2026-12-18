import { describe, expect, it } from "vite-plus/test";
import { redactPersonalDataValue } from "./personal-data-redact";

describe("structured payloads", () => {
	it("masks personal-data fields and personal data inside other strings", () => {
		const data = {
			id: "cust_123",
			name: "Jane Doe",
			email: "jane@example.com",
			contact: {
				phone: "+1 (415) 555-0132",
				note: "prefers email jane@example.com",
			},
			ssn: "123-45-6789",
			webUrl: "https://crm.example/customers/cust_123",
			tags: ["vip", "callback 415-555-0132"],
		};
		expect(redactPersonalDataValue(data)).toEqual({
			id: "cust_123",
			name: "Jane Doe",
			email: "[REDACTED]",
			contact: {
				phone: "[REDACTED]",
				note: "prefers email [REDACTED]",
			},
			ssn: "[REDACTED]",
			webUrl: "https://crm.example/customers/cust_123",
			tags: ["vip", "callback [REDACTED]"],
		});
	});

	it("preserves __proto__ as an own JSON field and redacts its contents", () => {
		const data = JSON.parse(
			'{"__proto__":{"a":"x","email":"jane@example.com"}}',
		);
		const redacted = redactPersonalDataValue(data);

		expect(Object.getPrototypeOf(redacted)).toBe(Object.prototype);
		expect(JSON.stringify(redacted)).toBe(
			'{"__proto__":{"a":"x","email":"[REDACTED]"}}',
		);
	});
});
