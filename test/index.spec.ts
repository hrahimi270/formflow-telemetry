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

	it("answers HEAD so uptime monitors don't read the endpoint as down", async () => {
		const response = await SELF.fetch("https://example.com", { method: "HEAD" });
		expect(response.status).toBe(200);
	});

	it("accepts a batch of events", async () => {
		const response = await SELF.fetch("https://example.com", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				batch: [
					{
						event: "plugin_heartbeat",
						distinct_id: "test-instance-uuid",
						properties: { plugin_version: "1.5.0" },
					},
					{
						event: "feature_gate_hit",
						distinct_id: "test-instance-uuid",
						properties: { feature: "webhooks", count: 3 },
					},
				],
			}),
		});
		expect(response.status).toBe(202);
	});

	it("accepts every event name the plugin can emit", async () => {
		// A name missing from the Worker allowlist is dropped silently, not
		// rejected, so this list is the only thing standing between a new plugin
		// event and a dataset that quietly never receives it.
		const names = [
			"plugin_installed",
			"plugin_heartbeat",
			"plugin_upgraded",
			"license_changed",
			"feature_gate_hit",
			"form_published",
			"export_performed",
		];
		for (const event of names) {
			const response = await SELF.fetch("https://example.com", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ event, distinct_id: "test-instance-uuid" }),
			});
			expect(response.status, `event ${event}`).toBe(202);
		}
	});

	it("rejects a batch containing a malformed entry", async () => {
		const response = await SELF.fetch("https://example.com", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				batch: [
					{ event: "plugin_heartbeat", distinct_id: "ok" },
					{ event: "plugin_heartbeat" },
				],
			}),
		});
		expect(response.status).toBe(400);
	});

	it("rejects an oversized batch", async () => {
		const batch = Array.from({ length: 61 }, () => ({
			event: "plugin_heartbeat",
			distinct_id: "test-instance-uuid",
		}));
		const response = await SELF.fetch("https://example.com", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ batch }),
		});
		expect(response.status).toBe(400);
	});

	it("still accepts the legacy single-event shape from published plugins", async () => {
		const response = await SELF.fetch("https://example.com", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				event: "plugin_installed",
				distinct_id: "legacy-install",
				properties: { plugin_version: "1.4.3" },
			}),
		});
		expect(response.status).toBe(202);
	});
});
