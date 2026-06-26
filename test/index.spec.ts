import {
	env,
	createExecutionContext,
	waitOnExecutionContext,
	SELF,
} from "cloudflare:test";
import { describe, it, expect } from "vitest";
import worker from "../src/index";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

describe("telemetry worker", () => {
	it("returns ok for GET health checks", async () => {
		const request = new IncomingRequest("http://example.com");
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("ok");
	});

	it("rejects non-POST methods", async () => {
		const response = await SELF.fetch("https://example.com", { method: "PUT" });
		expect(response.status).toBe(405);
	});

	it("rejects invalid JSON bodies", async () => {
		const response = await SELF.fetch("https://example.com", {
			method: "POST",
			body: "not json",
		});
		expect(response.status).toBe(400);
	});

	it("rejects payloads missing required fields", async () => {
		const response = await SELF.fetch("https://example.com", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ event: "plugin_heartbeat" }),
		});
		expect(response.status).toBe(400);
	});

	it("accepts a well-formed heartbeat", async () => {
		const response = await SELF.fetch("https://example.com", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				event: "plugin_heartbeat",
				distinct_id: "test-instance-uuid",
				properties: { plugin_version: "1.0.0" },
			}),
		});
		expect(response.status).toBe(202);
	});

	it("drops unknown event names", async () => {
		const response = await SELF.fetch("https://example.com", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				event: "something_else",
				distinct_id: "test-instance-uuid",
			}),
		});
		expect(response.status).toBe(202);
	});
});
