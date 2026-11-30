# Navigation route planning

The optional `navigation_plan_route` tool uses the server-side
[Google Routes API](https://developers.google.com/maps/documentation/routes/compute_route_directions).
It returns the distance and travel time for a route and its legs, in the supplied
waypoint order. The `handoff` object is compatible with the extended Android
Toolbox Maps route arguments. Giving those arguments to a separate approved
Maps tool asks the app to calculate or start its own route.

## Setup

Enable the Routes API in a Google Maps Platform project with billing and
restrict the key to that API. Put the key in an OpenClaw secret provider and
pass a SecretRef to the plugin. Explicitly allow the tool for the agents that
should be able to share route points with the service.

```json5
{
  plugins: {
    entries: {
      navigation: {
        enabled: true,
        config: {
          apiKey: { source: "env", provider: "default", id: "GOOGLE_ROUTES_API_KEY" },
        },
      },
    },
  },
  tools: { alsoAllow: ["navigation_plan_route"] },
}
```

Allow outbound HTTPS to `routes.googleapis.com` for the Gateway. Each call can
incur provider charges and transmits the supplied coordinates, place IDs, or
addresses to Google. The tool reads the credential from the host's live
prepared snapshot and sends at most one request per invocation. Route data is
returned to the calling agent and can appear in that session's history.

## Tool input

Supply an `origin`, `destination`, and up to nine ordered `waypoints`. A point
can be a text address, an object with `latitude` and `longitude`, or an object
with both `text` and `placeId`. `mode` may be `driving` (default), `walking`,
or `bicycling`.

```json
{
  "origin": { "latitude": 52.525, "longitude": 13.369 },
  "waypoints": ["Brandenburg Gate, Berlin"],
  "destination": "Alexanderplatz, Berlin",
  "mode": "driving"
}
```

Use the returned leg estimates for planning. Maps can choose a different
route when it receives the points, since it uses its own location and
traffic data. Place search and saved route plans are separate capabilities.
A private routing server such as OSRM or Valhalla would need its own provider
adapter and is a separate operator choice.
