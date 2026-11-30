import type { AnyAgentTool } from "openclaw/plugin-sdk/plugin-entry";
import { readResponseWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { jsonResult } from "openclaw/plugin-sdk/tool-results";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";

export const ROUTE_TOOL_NAME = "navigation_plan_route";

const ROUTES_HOST = "routes.googleapis.com";
const ROUTES_URL = `https://${ROUTES_HOST}/directions/v2:computeRoutes`;
const FIELD_MASK =
  "routes.distanceMeters,routes.duration,routes.legs.distanceMeters,routes.legs.duration";
const MODES = { driving: "DRIVE", walking: "WALK", bicycling: "BICYCLE" } as const;
const TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 16 * 1024;
const MAX_STOPS = 9;

const PlaceText = Type.String({
  minLength: 1,
  maxLength: 256,
  pattern: "^(?=.*\\S)[^|\\x00-\\x1f\\x7f]+$",
});
const PlaceId = Type.String({ minLength: 1, maxLength: 256, pattern: "^[A-Za-z0-9_-]+$" });
const Waypoint = Type.Union([
  PlaceText,
  Type.Object(
    {
      latitude: Type.Number({ minimum: -90, maximum: 90 }),
      longitude: Type.Number({ minimum: -180, maximum: 180 }),
    },
    { additionalProperties: false },
  ),
  Type.Object({ text: PlaceText, placeId: PlaceId }, { additionalProperties: false }),
]);
const RouteParams = Type.Object(
  {
    origin: Waypoint,
    destination: Waypoint,
    waypoints: Type.Optional(Type.Array(Waypoint, { maxItems: MAX_STOPS })),
    mode: Type.Optional(
      Type.Union([Type.Literal("driving"), Type.Literal("walking"), Type.Literal("bicycling")]),
    ),
  },
  { additionalProperties: false },
);

const ProviderMetrics = Type.Object({
  distanceMeters: Type.Optional(Type.Integer({ minimum: 0, maximum: 2_147_483_647 })),
  duration: Type.String({ pattern: "^\\d{1,10}(?:\\.\\d{1,9})?s$" }),
});
const ProviderResponse = Type.Object(
  {
    routes: Type.Optional(
      Type.Array(
        Type.Intersect([ProviderMetrics, Type.Object({ legs: Type.Array(ProviderMetrics) })]),
        { maxItems: 1 },
      ),
    ),
  },
  { additionalProperties: false },
);

function formatWaypoint(waypoint: Static<typeof Waypoint>) {
  if (typeof waypoint === "string") {
    const text = waypoint.trim();
    return { text, provider: { address: text } };
  }
  if ("placeId" in waypoint) {
    return {
      text: waypoint.text.trim(),
      placeId: waypoint.placeId,
      provider: { placeId: waypoint.placeId },
    };
  }
  return {
    text: `${waypoint.latitude},${waypoint.longitude}`,
    provider: { location: { latLng: waypoint } },
  };
}

function normalizeMetrics(metrics: Static<typeof ProviderMetrics>) {
  return {
    // Protobuf JSON may omit scalar zero even when the field is in the mask.
    distanceMeters: metrics.distanceMeters ?? 0,
    durationSeconds: Number(metrics.duration.slice(0, -1)),
  };
}

function routeFailureReason(status: number) {
  switch (status) {
    case 400:
      return "invalid_route";
    case 401:
    case 403:
      return "credential_rejected";
    case 429:
      return "rate_limited";
    default:
      return "provider_unavailable";
  }
}

class RouteCredentialChanged extends Error {}

export function createRoutePlanningTool(
  resolveCredential: () => string | undefined,
  fetchRoute: typeof fetchWithSsrFGuard = fetchWithSsrFGuard,
): AnyAgentTool {
  return {
    name: ROUTE_TOOL_NAME,
    label: "Plan route",
    description:
      "Plan a route with Google Routes from the supplied origin through ordered stops to the destination. " +
      "Use explicit addresses, coordinates, or text with a known place ID. Returns distance, travel time, " +
      "legs in the supplied order, and fields for a separate Maps handoff. Does not start navigation.",
    parameters: RouteParams,
    async execute(_id, params, signal) {
      signal?.throwIfAborted();
      if (!Check(RouteParams, params)) {
        return jsonResult({ status: "invalid_request", maxWaypoints: MAX_STOPS });
      }
      const apiKey = resolveCredential();
      if (!apiKey) {
        return jsonResult({ status: "unavailable", reason: "credential_unavailable" });
      }
      const origin = formatWaypoint(params.origin);
      const destination = formatWaypoint(params.destination);
      const stops = (params.waypoints ?? []).map(formatWaypoint);
      const mode = params.mode ?? "driving";
      let payload: unknown;
      try {
        const { response, release } = await fetchRoute({
          url: ROUTES_URL,
          requireHttps: true,
          maxRedirects: 0,
          policy: { hostnameAllowlist: [ROUTES_HOST] },
          capture: false,
          timeoutMs: TIMEOUT_MS,
          signal,
          beforeRequest: () => {
            signal?.throwIfAborted();
            if (resolveCredential() !== apiKey) {
              throw new RouteCredentialChanged();
            }
          },
          init: {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Goog-Api-Key": apiKey,
              "X-Goog-FieldMask": FIELD_MASK,
            },
            body: JSON.stringify({
              origin: origin.provider,
              destination: destination.provider,
              intermediates: stops.map((stop) => stop.provider),
              travelMode: MODES[mode],
            }),
          },
        });
        try {
          signal?.throwIfAborted();
          if (!response.ok) {
            return jsonResult({
              status: "unavailable",
              reason: routeFailureReason(response.status),
            });
          }
          const bytes = await readResponseWithLimit(response, MAX_RESPONSE_BYTES, {
            chunkTimeoutMs: TIMEOUT_MS,
            timeoutMs: TIMEOUT_MS,
            signal,
          });
          payload = JSON.parse(bytes.toString("utf8"));
        } finally {
          await release();
        }
      } catch (error) {
        signal?.throwIfAborted();
        const reason =
          error instanceof RouteCredentialChanged
            ? "credential_unavailable"
            : error instanceof SyntaxError
              ? "invalid_response"
              : "provider_unavailable";
        return jsonResult({ status: "unavailable", reason });
      }
      signal?.throwIfAborted();
      if (!Check(ProviderResponse, payload)) {
        return jsonResult({ status: "unavailable", reason: "invalid_response" });
      }
      const route = payload.routes?.[0];
      if (!route) {
        return jsonResult({ status: "no_route", source: "google_routes" });
      }
      if (route.legs.length !== stops.length + 1) {
        return jsonResult({ status: "unavailable", reason: "invalid_response" });
      }
      const waypointPlaceIds = stops.map((stop) => stop.placeId);
      return jsonResult({
        status: "planned",
        source: "google_routes",
        route: { ...normalizeMetrics(route), legs: route.legs.map(normalizeMetrics) },
        handoff: {
          origin: origin.text,
          ...(origin.placeId ? { originPlaceId: origin.placeId } : {}),
          destination: destination.text,
          ...(destination.placeId ? { placeId: destination.placeId } : {}),
          mode,
          ...(stops.length > 0 ? { waypoints: stops.map((stop) => stop.text) } : {}),
          ...(waypointPlaceIds.length > 0 && waypointPlaceIds.every(Boolean)
            ? { waypointPlaceIds }
            : {}),
        },
      });
    },
  };
}
