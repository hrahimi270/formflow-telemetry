/**
 * FormFlow telemetry ingestion worker.
 *
 * Receives anonymous usage pings from the FormFlow Strapi plugin and forwards
 * them to PostHog. The PostHog credentials live as Worker secrets
 * (POSTHOG_API_KEY, POSTHOG_HOST) and are never exposed to the plugin — the
 * plugin only knows this Worker's URL. That means we can rotate the PostHog key
 * or switch analytics backends without republishing the plugin on npm.
 *
 * Accepts two request shapes:
 * - `{ event, distinct_id, properties }` — a single event. Sent by plugin
 *   versions up to 1.4.3, which are published and will keep using it forever.
 * - `{ batch: [ {event, distinct_id, properties}, ... ] }` — the batched shape
 *   used from 1.5.0 on, where a day of activity ships in one request.
 */

interface Env {
	/** PostHog project API key (write-only). Set via `wrangler secret put POSTHOG_API_KEY`. */
	POSTHOG_API_KEY: string;
	/** PostHog ingestion host, e.g. https://eu.i.posthog.com. Set via `wrangler secret put POSTHOG_HOST`. */
	POSTHOG_HOST: string;
}

/**
 * Event names we accept. Anything else is dropped so the dataset stays clean.
 * MUST stay in sync with `TelemetryEvent` in the plugin's telemetry service —
 * an event missing here is silently discarded, not rejected.
 */
const ALLOWED_EVENTS = new Set([
	"plugin_installed",
	"plugin_heartbeat",
	"plugin_upgraded",
	"license_changed",
	"feature_gate_hit",
	"form_published",
	"export_performed",
]);

/**
 * Events carrying full install state. Their properties are mirrored into
 * PostHog `$set` so each install's person record reflects its current version,
 * plan and configuration — which makes "active installs on free tier with
 * webhooks configured" a property filter rather than a join.
 */
const STATE_EVENTS = new Set(["plugin_installed", "plugin_heartbeat"]);

/** Refuse absurd batches outright; a real install sends well under ten events. */
const MAX_BATCH_SIZE = 60;

interface TelemetryEvent {
	event: string;
	distinct_id: string;
	properties?: Record<string, unknown>;
}

function isValidEvent(body: unknown): body is TelemetryEvent {
	if (typeof body !== "object" || body === null) return false;
	const { event, distinct_id } = body as Record<string, unknown>;
	return (
		typeof event === "string" &&
		typeof distinct_id === "string" &&
		distinct_id.length > 0
	);
}

/**
 * Normalise either accepted request shape into a list of events, or return null
 * when the payload is unusable. An empty batch is a valid no-op, not an error.
 */
function parsePayload(body: unknown): TelemetryEvent[] | null {
	if (typeof body === "object" && body !== null && Array.isArray((body as { batch?: unknown }).batch)) {
		const batch = (body as { batch: unknown[] }).batch;
		if (batch.length > MAX_BATCH_SIZE) return null;
		if (!batch.every(isValidEvent)) return null;
		return batch as TelemetryEvent[];
	}
	if (isValidEvent(body)) return [body];
	return null;
}

export default {
	async fetch(request, env, ctx): Promise<Response> {
		// Health check / accidental browser visits. HEAD is included so uptime
		// monitors, which default to it, don't read the endpoint as down.
		if (request.method === "GET" || request.method === "HEAD") {
			return new Response("ok", { status: 200 });
		}

		if (request.method !== "POST") {
			return new Response("Method Not Allowed", { status: 405 });
		}

		let body: unknown;
		try {
			body = await request.json();
		} catch {
			return new Response("Invalid JSON", { status: 400 });
		}

		const events = parsePayload(body);
		if (events === null) {
			return new Response("Invalid payload", { status: 400 });
		}

		// Drop unknown event names silently — keep the dataset to our taxonomy.
		const accepted = events.filter((event) => ALLOWED_EVENTS.has(event.event));
		if (accepted.length === 0) {
			return new Response("Accepted", { status: 202 });
		}

		// If the secrets aren't configured, accept the ping but don't forward —
		// avoids constructing an invalid request and makes the cause obvious in logs.
		if (!env.POSTHOG_API_KEY || !env.POSTHOG_HOST) {
			console.error("PostHog secrets are not configured; dropping event");
			return new Response("Accepted", { status: 202 });
		}

		// Free server-side enrichment: Cloudflare tells us the requester's country.
		const country = request.cf?.country;

		const batch = accepted.map((event) => {
			const properties: Record<string, unknown> = {
				...(event.properties ?? {}),
				...(country ? { country } : {}),
				// The IP PostHog sees is this Worker's, not the install's — disable
				// its geoip so it doesn't mislabel everything with our datacenter.
				$geoip_disable: true,
			};

			if (STATE_EVENTS.has(event.event)) {
				properties.$set = {
					...(event.properties ?? {}),
					...(country ? { country } : {}),
				};
			}

			return {
				event: event.event,
				distinct_id: event.distinct_id,
				properties,
			};
		});

		// Forward without blocking the response; the plugin doesn't need (or wait
		// for) PostHog's reply. waitUntil keeps the Worker alive until it settles.
		ctx.waitUntil(
			fetch(`${env.POSTHOG_HOST}/batch/`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ api_key: env.POSTHOG_API_KEY, batch }),
			})
				.then(async (res) => {
					if (!res.ok) {
						console.error(
							`PostHog capture failed: ${res.status} ${await res.text()}`,
						);
					}
				})
				.catch((err) => console.error("PostHog forward error", err)),
		);

		return new Response("Accepted", { status: 202 });
	},
} satisfies ExportedHandler<Env>;
