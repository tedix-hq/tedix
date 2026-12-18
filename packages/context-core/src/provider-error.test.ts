import { expect, it } from "vite-plus/test";
import { classifyProviderError } from "./provider-error";

it.each([
	["rate_limit_error", "rate_limit", 10_000],
	["rate_limit_exceeded", "rate_limit", 10_000],
	["overloaded_error", "overloaded", 1_000],
])("classifies %s without an HTTP status", (code, family, retryAfterMs) => {
	expect(classifyProviderError(new Error(code))).toEqual({
		retryable: true,
		family,
		retryAfterMs,
	});
});
