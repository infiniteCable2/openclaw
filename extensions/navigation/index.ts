import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { getPreparedPluginSecretInput } from "openclaw/plugin-sdk/secret-input-runtime";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { createRoutePlanningTool, ROUTE_TOOL_NAME } from "./src/route-tool.js";

export default definePluginEntry({
  id: manifest.id,
  name: manifest.name,
  description: manifest.description,
  configSchema: { jsonSchema: manifest.configSchema },
  register(api) {
    api.registerTool(
      () =>
        createRoutePlanningTool(() => getPreparedPluginSecretInput(manifest.id, "apiKey").value),
      { name: ROUTE_TOOL_NAME, optional: true, workspaceAccess: false },
    );
  },
});
