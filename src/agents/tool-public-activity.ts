/** Local tool contract. No argument is public by default. */
export type PublicActivityPolicy = {
  /** Explicit opt-in for labels which convey more than the technical name. */
  useLabel?: boolean;
  actions?: { en: string; de: string };
  /** Only literal action keys declared by this tool may select a public translation. */
  operations?: Readonly<Record<string, { en: string; de: string }>>;
  labels?: Readonly<Record<string, { en: string; de: string; unit?: string }>>;
  params?: Readonly<Record<string, "boolean" | "number">>;
};
export type ActivityTool = {
  name: string;
  label?: string;
  publicActivity?: PublicActivityPolicy;
};
export type ToolActivityDetails = {
  tool?: string;
  action?: string;
  action_de?: string;
  params_labels?: Record<string, { en: string; de: string; unit?: string }>;
  has_details?: true;
  params?: Record<string, number | boolean>;
  redacted?: true;
  error_kind?: "timeout" | "denied" | "unavailable" | "invalid_input" | "failed";
};
export type ActivityOrigin = {
  runId?: string;
  parentToolCallId?: string;
  details: ToolActivityDetails;
};

// Only the local callback carries this evidence. Serialized events, model output,
// catalog arguments and external event producers cannot assert provenance.
export const activityOrigin = Symbol("openclaw.toolActivity");
export function readActivityOrigin(data: object): ActivityOrigin | undefined {
  return (data as { [activityOrigin]?: ActivityOrigin })[activityOrigin];
}

function publicLabel(value: unknown, limit: number): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= limit &&
    /^[\p{L}\p{N} °%._+():-]+$/u.test(value)
  );
}
export function projectToolStart(
  tool: ActivityTool | undefined,
  input: unknown,
): ToolActivityDetails {
  const details: ToolActivityDetails = {};
  if (tool && /^[a-zA-Z0-9._+:-]{1,32}$/u.test(tool.name)) {
    details.tool = tool.name;
    // A native spelling such as "Web Search" for web_search conveys no
    // extra data. Dynamic text, descriptions and MCP labels stay private.
    const normalize = (text: string) => text.replace(/[ _.-]/gu, "").toLowerCase();
    if (
      typeof tool.label === "string" &&
      /^[\p{L}\p{N} ._+():-]{1,64}$/u.test(tool.label) &&
      tool.label.trim() &&
      (tool.publicActivity?.useLabel ?? normalize(tool.label) === normalize(tool.name))
    ) {
      details.action = tool.label;
    }
    const policy = tool.publicActivity;
    const action =
      policy?.operations && input && typeof input === "object" && !Array.isArray(input)
        ? Object.getOwnPropertyDescriptor(input, "action")?.value
        : undefined;
    const titles =
      policy?.operations && typeof action === "string" && Object.hasOwn(policy.operations, action)
        ? policy.operations[action]
        : policy?.actions;
    if (titles && publicLabel(titles.en, 64) && publicLabel(titles.de, 64)) {
      details.action = titles.en;
      details.action_de = titles.de;
    }
  }
  if (input == null) {
    return details;
  }
  if (typeof input !== "object" || Array.isArray(input)) {
    return { ...details, redacted: true };
  }
  const policy = tool?.publicActivity?.params;
  const params: Record<string, boolean | number> = {};
  const keys = Object.keys(input);
  let count = 0;
  if (policy && details.tool) {
    for (const key of Object.keys(policy)) {
      if (count === 4) {
        break;
      }
      const wireKey = key.replace(/[A-Z]/gu, (c) => "_" + c.toLowerCase());
      if (
        !/^[a-z][a-z0-9_]{0,31}$/u.test(wireKey) ||
        wireKey === "constructor" ||
        wireKey === "prototype" ||
        Object.hasOwn(params, wireKey)
      ) {
        continue;
      }
      const field = Object.getOwnPropertyDescriptor(input, key);
      if (!field?.enumerable) {
        continue;
      }
      const value: unknown = field.value;
      if (
        (policy[key] === "boolean" && typeof value === "boolean") ||
        (policy[key] === "number" &&
          typeof value === "number" &&
          Number.isFinite(value) &&
          Math.abs(value) <= 10000)
      ) {
        params[wireKey] = value;
        const label = tool?.publicActivity?.labels?.[key];
        if (
          label &&
          publicLabel(label.en, 48) &&
          publicLabel(label.de, 48) &&
          (!label.unit || publicLabel(label.unit, 12))
        ) {
          (details.params_labels ??= {})[wireKey] = {
            en: label.en,
            de: label.de,
            ...(label.unit ? { unit: label.unit } : {}),
          };
        }
        count++;
      }
    }
  }
  if (count) {
    details.params = params;
  }
  if (keys.length > count) {
    details.redacted = true;
  }
  return details;
}

export function publicFailure(status: unknown): ToolActivityDetails["error_kind"] {
  switch (status) {
    case "timeout":
    case "timed_out":
    case "expired":
      return "timeout";
    case "denied":
    case "rejected":
    case "blocked":
    case "forbidden":
      return "denied";
    case "unavailable":
    case "disabled":
      return "unavailable";
    case "invalid":
    case "invalid_input":
    case "validation_error":
      return "invalid_input";
    default:
      return "failed";
  }
}
