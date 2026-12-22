import { expect, it } from "vite-plus/test";
import { redactPersonalDataValue } from "./personal-data-redact";

it("masks sensitive fields and free text inside nested records and arrays", () => {
	const data = {
		contact: { phone: "extension 123" },
		webUrl: "https://crm.example/customers/cust_123",
		tags: ["vip", "callback 415-555-0132"],
	};

	expect(redactPersonalDataValue(data)).toEqual({
		contact: { phone: "[REDACTED]" },
		webUrl: data.webUrl,
		tags: ["vip", "callback [REDACTED]"],
	});
});

it("preserves __proto__ as an own JSON field and redacts its contents", () => {
	const data = JSON.parse('{"__proto__":{"a":"x","email":"jane@example.com"}}');
	const redacted = redactPersonalDataValue(data);

	expect(Object.getPrototypeOf(redacted)).toBe(Object.prototype);
	expect(JSON.parse(JSON.stringify(redacted))).toEqual({
		["__proto__"]: { a: "x", email: "[REDACTED]" },
	});
});
