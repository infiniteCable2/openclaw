import { describe, expect, it, vi } from "vitest";
import { createRoutePlanningTool } from "./route-tool.js";

const SYNTHETIC_ORIGIN = { latitude: 47.61, longitude: -122.33 };
const SYNTHETIC_DESTINATION = { text: "End point", placeId: "end_fixture" };
const SYNTHETIC_KEY = "not-a-real-key";

function transport(payload: unknown, status = 200) {
  const release = vi.fn(async () => {});
  const fetchRoute = vi.fn<typeof import("openclaw/plugin-sdk/ssrf-runtime").fetchWithSsrFGuard>(
    async (request) => {
      request.beforeRequest?.();
      return {
        response: Response.json(payload, { status }),
        finalUrl: request.url,
        release,
      };
    },
  );
  return { fetchRoute, release };
}

describe("navigation_plan_route", () => {
  it("preserves the requested order on the wire and in the Maps handoff", async () => {
    const legs = [
      { distanceMeters: 100, duration: "2s" },
      { distanceMeters: 200, duration: "5s" },
      { distanceMeters: 300, duration: "7.5s" },
    ];
    const { fetchRoute, release } = transport({
      routes: [{ distanceMeters: 600, duration: "14.5s", legs }],
    });
    const tool = createRoutePlanningTool(() => SYNTHETIC_KEY, fetchRoute);
    const result = await tool.execute("route", {
      origin: SYNTHETIC_ORIGIN,
      destination: SYNTHETIC_DESTINATION,
      waypoints: [
        { text: "First stop", placeId: "z_fixture" },
        { text: "Second stop", placeId: "a_fixture" },
      ],
      mode: "walking",
    });

    const request = fetchRoute.mock.calls[0]?.[0];
    expect(fetchRoute).toHaveBeenCalledTimes(1);
    expect(request).toMatchObject({
      url: "https://routes.googleapis.com/directions/v2:computeRoutes",
      maxRedirects: 0,
      capture: false,
      init: {
        method: "POST",
        headers: {
          "X-Goog-Api-Key": SYNTHETIC_KEY,
          "X-Goog-FieldMask":
            "routes.distanceMeters,routes.duration,routes.legs.distanceMeters,routes.legs.duration",
        },
      },
    });
    const body = request?.init?.body;
    if (typeof body !== "string") {
      throw new Error("Expected a serialized route request body");
    }
    expect(JSON.parse(body)).toEqual({
      origin: { location: { latLng: SYNTHETIC_ORIGIN } },
      destination: { placeId: "end_fixture" },
      intermediates: [{ placeId: "z_fixture" }, { placeId: "a_fixture" }],
      travelMode: "WALK",
    });
    expect(result.details).toEqual({
      status: "planned",
      source: "google_routes",
      route: {
        distanceMeters: 600,
        durationSeconds: 14.5,
        legs: [
          { distanceMeters: 100, durationSeconds: 2 },
          { distanceMeters: 200, durationSeconds: 5 },
          { distanceMeters: 300, durationSeconds: 7.5 },
        ],
      },
      handoff: {
        origin: "47.61,-122.33",
        destination: "End point",
        placeId: "end_fixture",
        waypoints: ["First stop", "Second stop"],
        waypointPlaceIds: ["z_fixture", "a_fixture"],
        mode: "walking",
      },
    });
    expect(release).toHaveBeenCalledOnce();
  });

  it("rejects invalid input and missing credentials before opening a network request", async () => {
    const { fetchRoute } = transport({});
    const tool = createRoutePlanningTool(() => undefined, fetchRoute);
    expect(
      (await tool.execute("bad", { origin: { latitude: 91, longitude: 0 }, destination: "End" }))
        .details,
    ).toMatchObject({ status: "invalid_request" });
    expect(
      (await tool.execute("no-key", { origin: SYNTHETIC_ORIGIN, destination: "End" })).details,
    ).toEqual({ status: "unavailable", reason: "credential_unavailable" });
    expect(fetchRoute).not.toHaveBeenCalled();
  });

  it("refuses the effect if the prepared credential disappears before send", async () => {
    const { fetchRoute } = transport({});
    const resolveCredential = vi.fn<() => string | undefined>().mockReturnValueOnce(SYNTHETIC_KEY);
    const tool = createRoutePlanningTool(resolveCredential, fetchRoute);
    const result = await tool.execute("revoked", { origin: SYNTHETIC_ORIGIN, destination: "End" });

    expect(result.details).toEqual({ status: "unavailable", reason: "credential_unavailable" });
    expect(resolveCredential).toHaveBeenCalledTimes(2);
  });

  it("preserves a zero-length route when protobuf omits its zero distances", async () => {
    const { fetchRoute } = transport({ routes: [{ duration: "0s", legs: [{ duration: "0s" }] }] });
    const tool = createRoutePlanningTool(() => SYNTHETIC_KEY, fetchRoute);
    const result = await tool.execute("zero", {
      origin: SYNTHETIC_ORIGIN,
      destination: SYNTHETIC_ORIGIN,
    });

    expect(result.details).toMatchObject({
      status: "planned",
      route: {
        distanceMeters: 0,
        durationSeconds: 0,
        legs: [{ distanceMeters: 0, durationSeconds: 0 }],
      },
    });
  });

  it.each([
    { status: 200, payload: {}, result: { status: "no_route", source: "google_routes" } },
    {
      status: 200,
      payload: { routes: [{ duration: "0s", legs: [] }] },
      result: { status: "unavailable", reason: "invalid_response" },
    },
    {
      status: 429,
      payload: { error: { message: "A provider error can echo sensitive route details" } },
      result: { status: "unavailable", reason: "rate_limited" },
    },
  ])(
    "reports a bounded outcome for status $status and releases the response",
    async ({ status, payload, result }) => {
      const { fetchRoute, release } = transport(payload, status);
      const tool = createRoutePlanningTool(() => SYNTHETIC_KEY, fetchRoute);
      expect(
        (
          await tool.execute("outcome", {
            origin: SYNTHETIC_ORIGIN,
            destination: SYNTHETIC_DESTINATION,
          })
        ).details,
      ).toEqual(result);
      expect(release).toHaveBeenCalledOnce();
    },
  );
});
