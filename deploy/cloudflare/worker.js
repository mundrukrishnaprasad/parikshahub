/**
 * Cloudflare Worker reverse proxy for the public ParikshaHub review build.
 *
 * The Worker gives the submission a stable HTTPS hostname while the full
 * platform (PostgreSQL, RabbitMQ, Redis and the Node services) runs in Docker.
 * It forwards every request to the tunnel origin in the ORIGIN variable and
 * preserves methods, bodies, authentication headers and binary responses.
 */
export default {
  async fetch(request, env) {
    const incoming = new URL(request.url);
    const origin = new URL(env.ORIGIN);
    const target = new URL(incoming.pathname + incoming.search, origin);

    const headers = new Headers(request.headers);
    headers.set("host", origin.host);
    headers.set("x-forwarded-host", incoming.host);
    headers.set("x-forwarded-proto", incoming.protocol.replace(":", ""));
    headers.delete("cf-connecting-ip");
    headers.delete("cf-ipcountry");
    headers.delete("cf-ray");
    headers.delete("cf-visitor");
    headers.delete("cdn-loop");

    const init = {
      method: request.method,
      headers,
      redirect: "manual"
    };

    if (request.method !== "GET" && request.method !== "HEAD") {
      init.body = request.body;
    }

    let upstream;
    try {
      upstream = await fetch(target, init);
    } catch (error) {
      return new Response(
        JSON.stringify({
          error: "origin_unreachable",
          message: "The ParikshaHub origin tunnel is not running.",
          detail: String(error)
        }),
        { status: 502, headers: { "content-type": "application/json" } }
      );
    }

    const responseHeaders = new Headers(upstream.headers);
    const location = responseHeaders.get("location");
    if (location) {
      try {
        const resolved = new URL(location, target);
        if (resolved.host === origin.host) {
          resolved.protocol = incoming.protocol;
          resolved.host = incoming.host;
          responseHeaders.set("location", resolved.toString());
        }
      } catch {
        // Keep the original location when it cannot be parsed.
      }
    }

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders
    });
  }
};
