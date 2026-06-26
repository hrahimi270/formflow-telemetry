/**
 * FormFlow telemetry ingestion worker.
 *
 * Receives anonymous usage pings from the FormFlow Strapi plugin and forwards
 * them to PostHog. The PostHog credentials live as Worker secrets
 * (POSTHOG_API_KEY, POSTHOG_HOST) and are never exposed to the plugin — the
 * plugin only knows this Worker's URL. That means we can rotate the PostHog key
 * or switch analytics backends without republishing the plugin on npm.
 */

interface Env {
	/** PostHog project API key (write-only). Set via `wrangler secret put POSTHOG_API_KEY`. */
	POSTHOG_API_KEY: string;
	/** PostHog ingestion host, e.g. https://eu.i.posthog.com. Set via `wrangler secret put POSTHOG_HOST`. */
	POSTHOG_HOST: string;
}

/** Event names we accept. Anything else is dropped so the dataset stays clean. */
const ALLOWED_EVENTS = new Set(["plugin_installed", "plugin_heartbeat"]);

interface TelemetryPayload {
	event: string;
	distinct_id: string;
	properties?: Record<string, unknown>;
}

function isValidPayload(body: unknown): body is TelemetryPayload {
	if (typeof body !== "object" || body === null) return false;
	const { event, distinct_id } = body as Record<string, unknown>;
	return (
		typeof event === "string" &&
		typeof distinct_id === "string" &&
		distinct_id.length > 0
	);
}

export default {
	async fetch(request, env, ctx): Promise<Response> {
		// Health check / accidental browser visits.
		if (request.method === "GET") {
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

		if (!isValidPayload(body)) {
			return new Response("Invalid payload", { status: 400 });
		}

		// Drop unknown event names silently — keep the dataset to our taxonomy.
		if (!ALLOWED_EVENTS.has(body.event)) {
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

		const posthogPayload = {
			api_key: env.POSTHOG_API_KEY,
			event: body.event,
			distinct_id: body.distinct_id,
			properties: {
				...(body.properties ?? {}),
				...(country ? { country } : {}),
				// The IP PostHog sees is this Worker's, not the install's — disable
				// its geoip so it doesn't mislabel everything with our datacenter.
				$geoip_disable: true,
			},
		};

		// Forward without blocking the response; the plugin doesn't need (or wait
		// for) PostHog's reply. waitUntil keeps the Worker alive until it settles.
		ctx.waitUntil(
			fetch(`${env.POSTHOG_HOST}/capture/`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(posthogPayload),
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
