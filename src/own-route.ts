/** trillion-context route aliases.
 *
 *  The proxy's own URL space was inherited from billion-context: `/__bili/…`
 *  (management plane + web UI) and `/bili/<upstream>` (the forwarding tunnel,
 *  which doubles as the "already routed — do not compress again" signal). The
 *  trillion names are accepted as aliases:
 *
 *    /__trillion/…          ≡ /__bili/…
 *    /trillion/<upstream>   ≡ /bili/<upstream>
 *
 *  The server rewrites an alias to the canonical form at the single request
 *  entry (handle(), the WS upgrade bridge, the inline web listener), BEFORE the
 *  admin dispatch and the management-plane gate, so every route table and gate
 *  keeps matching one form. Every place that recognises "is this one of our
 *  own addresses" outside the request entry (recursion guards, URL unwrapping,
 *  routed-URL detection) uses the helpers below so both spellings count.
 *  Our own clients keep emitting the canonical `/__bili/` and `/bili/` forms in
 *  this release. */

const TUNNEL_PREFIX = "/bili/";
const TUNNEL_PREFIX_ALIAS = "/trillion/";
/** First path segment of the tunnel, both spellings (no slashes). */
const TUNNEL_SEGMENTS: readonly string[] = ["bili", "trillion"];

/** Rewrite an alias request target to its canonical form; anything else is
 *  returned unchanged. Origin-form targets only (`/…`). */
export function canonicalRouteUrl(url: string): string {
    if (url.startsWith("/__trillion")) {
        const rest = url.slice("/__trillion".length);
        if (rest === "" || rest[0] === "/" || rest[0] === "?" || rest[0] === "#") return "/__bili" + rest;
        return url;
    }
    if (url.startsWith(TUNNEL_PREFIX_ALIAS)) return TUNNEL_PREFIX + url.slice(TUNNEL_PREFIX_ALIAS.length);
    return url;
}

/** Path (or origin-form URL) is on the management plane: `/__bili/…`,
 *  `/__trillion/…` or `/__acp/…` (exact prefix dirs, as before). */
export function isOwnAdminPath(p: string | undefined): boolean {
    if (p === undefined) return false;
    return p === "/__bili/" || p.startsWith("/__bili/")
        || p === "/__trillion/" || p.startsWith("/__trillion/")
        || p === "/__acp/" || p.startsWith("/__acp/");
}

/** A full URL (any position) contains a management-plane path. */
export function containsOwnAdminPath(url: string): boolean {
    return url.includes("/__bili/") || url.includes("/__trillion/") || url.includes("/__acp/");
}

/** A URL path begins with the tunnel prefix (either spelling). */
export function isOwnTunnelPath(p: string): boolean {
    return p.startsWith(TUNNEL_PREFIX) || p.startsWith(TUNNEL_PREFIX_ALIAS);
}

/** `x-trillion-*` request headers are accepted as aliases of the inherited
 *  `x-bili-*` ones: renamed in place at the request entry (handle(), the WS
 *  upgrade bridge), next to canonicalRouteUrl, so every reader keeps matching
 *  one spelling. When both arrive the `x-trillion-*` value wins (as with the
 *  environment variables). Our own clients keep sending `x-bili-*`: after a
 *  host restart a new plugin may still be talking to an older proxy that only
 *  knows those. Header names are lowercase on IncomingMessage. */
export function canonicalOwnHeaders(headers: Record<string, string | string[] | undefined>): void {
    for (const key of Object.keys(headers)) {
        if (!key.startsWith("x-trillion-") || key.length === "x-trillion-".length) continue;
        const value = headers[key];
        delete headers[key];
        if (value !== undefined) headers["x-bili-" + key.slice("x-trillion-".length)] = value;
    }
}

/** A URL contains a tunnel segment anywhere (either spelling). */
export function containsOwnTunnelPath(url: string): boolean {
    return url.includes(TUNNEL_PREFIX) || url.includes(TUNNEL_PREFIX_ALIAS);
}

/** Locate the first tunnel prefix in a URL: index of the leading slash and
 *  the prefix length, or undefined. */
export function findOwnTunnelPrefix(url: string): { index: number; length: number } | undefined {
    const a = url.indexOf(TUNNEL_PREFIX);
    const b = url.indexOf(TUNNEL_PREFIX_ALIAS);
    if (a < 0 && b < 0) return undefined;
    if (b < 0 || (a >= 0 && a <= b)) return { index: a, length: TUNNEL_PREFIX.length };
    return { index: b, length: TUNNEL_PREFIX_ALIAS.length };
}

/** First path segment names the tunnel (either spelling). */
export function isOwnTunnelSegment(segment: string | undefined): boolean {
    return segment !== undefined && TUNNEL_SEGMENTS.includes(segment);
}
