import { AsyncLocalStorage } from "node:async_hooks";
import { isSensitiveFieldKey, redactToolPayloadText } from "../logging/redact.js";
import { splitShellArgs } from "../utils/shell-argv.js";

type EvidenceKind =
  | "requested"
  | "effective"
  | "started"
  | "result"
  | "output"
  | "finished"
  | "warning";
type Entry = { kind: EvidenceKind; at_ms: number; text: string; masked?: true };
type Trace = { entries: Entry[]; truncated?: true; attempts: number };
const current = new AsyncLocalStorage<
  (kind: EvidenceKind, text: string, masked?: boolean) => void
>();
const scopes = new Map<string, ReturnType<typeof createEvidenceScope>>();
const hidden = "[redacted]";
const sensitive =
  /(?:password|passwd|secret|credential|api[_-]?key|token|authorization|cookie|bearer\b|private[_ -]?key|\bsk-[a-z0-9_-]{8,})/iu;
const fields = new Set([
  "command",
  "args",
  "path",
  "query",
  "url",
  "action",
  "timeout",
  "timeoutMs",
  "yieldMs",
  "background",
  "host",
  "pty",
  "workdir",
  "env",
  "enabled",
  "temperatureC",
  "count",
  "limit",
  "offset",
  "status",
  "statusCode",
  "passed",
  "failed",
  "skipped",
  "total",
  "signal",
  "isError",
  "timedOut",
  "exitCode",
  "durationMs",
  "ok",
  "error",
  "message",
  "output",
  "text",
  "content",
  "details",
  "type",
  "result",
  "code",
  "success",
  "temperature",
  "target",
  "deviceId",
  "method",
  "language",
  "maxChars",
  "provider",
  "title",
  "reason",
  "maxResults",
  "stdout",
  "stderr",
]);
const statuses =
  /^(?:true|false|running|failed|completed|success|error|blocked|cancelled|aborted|unknown|ok|gateway|sandbox|node|text|json|pending|timeout|denied|unavailable|invalid_input)$/u;
// Native redaction is a veto, never an authorization to display arbitrary text.
// Even the partially masked form of a credential must not reach the reader.
function containsSecret(text: string) {
  try {
    return sensitive.test(text) || redactToolPayloadText(text) !== text;
  } catch {
    return true;
  }
}
const executable =
  /^(?:git|ls|pwd|date|whoami|uptime|df|free|uname|node|python3?|pnpm|npm|yarn|bun|vitest|jest|pytest|tsc|cargo|go|systemctl|nvidia-smi|curl|wget|bash|sh|rg|cat|grep)$/u;
const operations =
  /^(?:status|diff|log|branch|rev-parse|test|run|build|lint|check|typecheck|format|coverage|vitest|jest|pytest|tsc|version)$/u;
const options =
  /^(?:--(?:version|help|short|stat|porcelain|oneline|show-toplevel|no-pager|no-color|check|run|coverage|silent|verbose|noEmit|offline|recursive|watch=false|frozen-lockfile|passWithNoTests)|-[halvV]+)$/u;
// Project categories, not a general filename or arbitrary filter expression.
const projectSegment =
  /^(?:src|test|tests|lib|docs|packages|extensions|scripts|ui|app|core|matrix|timeline|gateway|agents|components|unit|integration|e2e|web|api)$/u;
function isProjectTarget(value: string) {
  if (value === ".") {
    return true;
  }
  const segments = value.replace(/^\.\//u, "").replace(/\/$/u, "").split("/");
  return segments.length <= 4 && segments.every((part) => projectSegment.test(part));
}
const errorCode =
  /^(?:EACCES|EPERM|ENOENT|ENOTDIR|ENOSPC|EEXIST|EPIPE|EADDRINUSE|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL|ELIFECYCLE|SIGTERM|SIGKILL|SIGINT|ERR_ABORTED|ABORT_ERR|TS\d{4}|timed_out|cancelled|aborted|failed|denied|blocked|unavailable|invalid_input)$/u;
// No userinfo, subdomain guesses, private IPs, ports, paths, query strings or fragments.
function publicEndpoint(value: string) {
  const match =
    /^(https?):\/\/(api\.open-meteo\.com|geocoding-api\.open-meteo\.com|wttr\.in|api\.weather\.gov|api\.met\.no|api\.github\.com|registry\.npmjs\.org)(?:[/?#][^\s]*)?$/u.exec(
      value,
    );
  return match ? match[1] + "://" + match[2] + "/" + hidden : undefined;
}

function networkPreview(argv: string[]) {
  const shown = [argv[0]];
  for (let i = 1; i < argv.length && i <= 24; i++) {
    const arg = argv[i] ?? "";
    if (
      /^(?:-[fsSLIiq]+|--silent|--show-error|--fail|--location|--head|--get|--compressed|--spider|--quiet)$/u.test(
        arg,
      )
    ) {
      shown.push(arg);
    } else if (
      /^(?:--max-time|--connect-timeout|-m|--timeout)$/u.test(arg) &&
      /^\d{1,3}$/u.test(argv[i + 1] ?? "")
    ) {
      shown.push(arg, argv[++i]);
    } else {
      shown.push(publicEndpoint(arg) ?? hidden);
      return shown.join(" ");
    }
  }
  return [...shown, hidden].join(" ");
}

function commandPreview(command: string) {
  const credential = containsSecret(command.slice(0, 8192));
  const limited = command.slice(0, 8192);
  const program = /^\s*(?:\/(?:usr\/)?bin\/)?([a-z0-9-]+)(?=\s|$)/u.exec(limited)?.[1];
  if (!program || !executable.test(program) || containsSecret(program)) {
    return { text: hidden, credential };
  }
  const onlyProgram = { text: program + " " + hidden, credential };
  if (credential || command.length > limited.length) {
    return onlyProgram;
  }
  // Fold literal continuations only. Never interpret a second command, a here
  // document, a substitution or the body of an interpreter as safe arguments.
  const simple = limited
    .replace(/\\\r?\n/gu, " ")
    .trim()
    .replace(/^\/(?:usr\/)?bin\//u, "");
  if (simple.includes("\0") || /[\r\n\x60$<>|;]/u.test(simple)) {
    return onlyProgram;
  }
  const argv = splitShellArgs(simple, { rejectShellSyntax: true });
  if (!argv || argv[0] !== program || argv.length > 128) {
    return onlyProgram;
  }
  if (argv.some(containsSecret)) {
    return { ...onlyProgram, credential: true };
  }
  if (program === "curl" || program === "wget") {
    return { text: networkPreview(argv), credential };
  }
  if (argv.length > 32 || /[^a-zA-Z0-9._=/ -]/u.test(simple)) {
    return onlyProgram;
  }
  const shown = [argv[0]];
  let paths = false;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) {
      shown.push(hidden);
      break;
    }
    if (paths) {
      if (!isProjectTarget(arg)) {
        shown.push(hidden);
        break;
      }
    } else if (arg === "--") {
      paths = true;
    } else if (/^(?:--filter|-F|--project|--dir|-C)$/u.test(arg)) {
      shown.push(arg);
      const target = argv[++i];
      if (!target || !isProjectTarget(target)) {
        shown.push(hidden);
        break;
      }
      shown.push(target);
      continue;
    } else if (arg.startsWith("--filter=") && isProjectTarget(arg.slice(9))) {
      shown.push(arg);
      continue;
    } else if (!operations.test(arg) && !options.test(arg)) {
      // An unknown option may consume following arguments, even tokens that
      // look like options. Never resume interpretation after a hidden token.
      shown.push(hidden);
      break;
    }
    shown.push(arg);
  }
  return { text: shown.join(" "), credential };
}

// Reconstruct only closed result formats. Ignore names of tests, files,
// people, machine addresses, arbitrary error text and untrusted ANSI escapes.
const testSummary =
  /^(?:(?:Test Files|Test Suites|Tests|Suites|Snapshots):? +)?\d{1,6} (?:passed|failed|skipped|todo|pending|total)(?:(?:, | \| )\d{1,6} (?:passed|failed|skipped|todo|pending|total)){0,5}(?: \(\d{1,6}\))?$/u;
const runner = /^(?:pnpm|npm|yarn|bun|vitest|jest|pytest|cargo|go)(?: |$)/u;
function outputPreview(output: string, command: string) {
  const limited = output.slice(0, 8192);
  const credential = containsSecret(limited);
  const network = /^(?:curl|wget) /u.test(command);
  if (credential || (command.includes(hidden) && !network)) {
    return { text: hidden, credential, masked: true };
  }
  const testRun =
    runner.test(command) && /(?:^| )(?:test|vitest|jest|pytest)(?: |$)/u.test(command);
  const lines = limited.split("\n");
  const parts: string[] = [];
  let masked = output.length > limited.length;
  if (masked) {
    lines.pop();
  }
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    if (parts.length >= 8) {
      masked = true;
      break;
    }
    if (network) {
      // Only a protocol status or a bounded client error class. No body text.
      const status = /^HTTP\/(?:1\.[01]|2|3) ([1-5]\d\d)(?: [A-Za-z ]{1,40})?$/u.exec(line);
      const failure = /^curl: \((\d{1,2})\)(?: |$)/u.exec(line);
      if (status) {
        parts.push("HTTP " + status[1]);
      } else if (failure) {
        parts.push("curl error " + failure[1]);
        masked = true;
      } else {
        masked = true;
      }
      continue;
    }
    if (
      line.length <= 160 &&
      (statuses.test(line) ||
        errorCode.test(line) ||
        (testRun &&
          (testSummary.test(line) ||
            /^# (?:tests|suites|pass|fail|skipped|cancelled|todo) \d{1,6}$/u.test(line) ||
            /^(?:Duration|Time:?) +\d{1,5}(?:\.\d{1,3})? ?(?:ms|s)$/u.test(line))) ||
        (command.endsWith(" --version") && /^v?\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(line)))
    ) {
      parts.push(line);
    } else {
      masked = true;
    }
  }
  if (!parts.length) {
    masked = true;
  }
  if (masked) {
    parts.push(hidden);
  }
  return { text: parts.join("\n"), credential, masked };
}

export function safeActivityTitle(value: unknown) {
  if (
    typeof value !== "string" ||
    value.length > 200 ||
    containsSecret(value) ||
    /[^\p{L}\p{N} ,.?()!–-]/u.test(value) ||
    /[\p{L}\d]{32}|\d{7}/u.test(value)
  ) {
    return;
  }
  return value.trim() || undefined;
}
function describe(input: unknown, kind: EvidenceKind) {
  let count = 0,
    masked = false,
    truncated = false;
  const warnings = new Set<string>();
  const hide = () => {
    masked = true;
    return hidden;
  };
  function visit(value: unknown, key: string, depth: number, path: string): unknown {
    if (++count > 48 || depth > 4) {
      truncated = true;
      return hide();
    }
    if (key === "env") {
      warnings.add(path + " environment");
      return hide();
    }
    if (typeof value === "string") {
      if (key === "command" && depth === 1 && kind !== "result") {
        const preview = commandPreview(value);
        if (preview.credential) {
          warnings.add(path + " suspicious value");
        }
        if (preview.text.includes(hidden)) {
          masked = true;
        }
        return preview.text;
      }
      if (containsSecret(value.slice(0, 8192))) {
        warnings.add(path + " suspicious value");
        return hide();
      }
      if (key === "url" && kind !== "result" && depth === 1) {
        const endpoint = publicEndpoint(value);
        masked = true;
        return endpoint ?? hidden;
      }
      if (value.length > 64) {
        return hide();
      }
      if (
        /^(?:target|host)$/u.test(key) &&
        /^(?:host|gateway|sandbox|node|local|auto)$/u.test(value)
      ) {
        return value;
      }
      if (
        (key === "method" && /^(?:GET|HEAD|POST|PUT|PATCH|DELETE)$/u.test(value)) ||
        (key === "action" &&
          /^(?:read|write|status|list|search|open|fetch|test|check|start|stop|send|run|update|set_temperature|set_mode|turn_on|turn_off)$/u.test(
            value,
          )) ||
        (key === "language" && /^(?:de|en|json|typescript|javascript|python|bash|sh)$/u.test(value))
      ) {
        return value;
      }
      if (/^(?:path|workdir)$/u.test(key) && isProjectTarget(value)) {
        return value;
      }
      if (/^(?:code|error|reason|signal|stderr)$/u.test(key) && errorCode.test(value)) {
        return value;
      }
      return /^(?:status|type|result|state|ok|success)$/u.test(key) && statuses.test(value)
        ? value
        : hide();
    }
    if (value === null) {
      return null;
    }
    if (typeof value === "boolean") {
      return /^(?:pty|background|ok|enabled|success|isError|timedOut)$/u.test(key) ? value : hide();
    }
    if (typeof value === "number" && Number.isInteger(value)) {
      if (key === "statusCode" && value >= 100 && value <= 599) {
        return value;
      }
      if (/^(?:passed|failed|skipped|total)$/u.test(key) && value >= 0 && value <= 999999) {
        return value;
      }
    }
    if (
      typeof value === "number" &&
      Number.isFinite(value) &&
      Math.abs(value) <= 86400000 &&
      /^(?:durationMs|exitCode|count|limit|offset|temperatureC|temperature|timeout|timeoutMs|yieldMs|maxChars|maxResults)$/u.test(
        key,
      )
    ) {
      return value;
    }
    if (!value || typeof value !== "object") {
      return hide();
    }
    const result: Record<string, unknown> = {};
    let index = 0;
    for (const name in value) {
      if (!Object.hasOwn(value, name)) {
        continue;
      }
      if (count >= 48 || index >= 24) {
        truncated = true;
        break;
      }
      index++;
      const field = Object.getOwnPropertyDescriptor(value, name);
      const label = fields.has(name) ? name : "field_" + index;
      const location = path ? path + "." + label : label;
      if (name.length > 128 || sensitive.test(name) || isSensitiveFieldKey(name)) {
        warnings.add(location + " credential field");
        result[label] = hide();
        continue;
      }
      // Unknown envelopes may contain another person's data. Do not descend
      // merely because a nested property looks like a recognized field.
      if (!field || !("value" in field) || !fields.has(name)) {
        if (
          field &&
          "value" in field &&
          typeof field.value === "string" &&
          containsSecret(field.value.slice(0, 8192))
        ) {
          warnings.add(location + " suspicious value");
        }
        result[label] = hide();
        continue;
      }
      const child: unknown = field.value;
      if (label === "content" && Array.isArray(child)) {
        for (let i = 0; i < Math.min(child.length, 8); i++) {
          const item = Object.getOwnPropertyDescriptor(child, String(i))?.value;
          if (!item || typeof item !== "object") {
            continue;
          }
          const text = Object.getOwnPropertyDescriptor(item, "text")?.value;
          if (typeof text === "string" && containsSecret(text.slice(0, 8192))) {
            warnings.add(location + "[" + i + "].text suspicious value");
          }
        }
      }
      if (
        child &&
        typeof child === "object" &&
        !/^(?:details|error|result|args|env)$/u.test(label)
      ) {
        result[label] = hide();
        continue;
      }
      result[label] = visit(child, label, depth + 1, location);
    }
    return result;
  }
  const text = JSON.stringify(visit(input, "value", 0, ""));
  return { text, masked, truncated, warnings };
}
export function createEvidenceScope() {
  const traces = new Map<string, Trace>();
  const runs = new Set<string>();
  let remaining = 65536;
  let closed = false;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  function append(trace: Trace, kind: EvidenceKind, text: string, masked = false) {
    for (let i = 0; i < text.length; i += 1024) {
      const chunk = text.slice(i, i + 1024);
      if (trace.entries.length >= 128 || remaining < chunk.length + 40) {
        trace.truncated = true;
        break;
      }
      remaining -= chunk.length + 40;
      trace.entries.push({
        kind,
        text: chunk,
        at_ms: Date.now(),
        ...(masked ? { masked: true as const } : {}),
      });
    }
  }
  function record(trace: Trace, kind: EvidenceKind, input: unknown) {
    try {
      const preview = describe(input, kind);
      for (const note of preview.warnings) {
        append(trace, "warning", kind + " " + note + " masked", true);
      }
      if (preview.truncated) {
        trace.truncated = true;
      }
      append(trace, kind, preview.text, preview.masked);
    } catch {
      trace.truncated = true;
    }
  }
  const scope = {
    bind(runId: string) {
      if (
        !runId ||
        closed ||
        runs.has(runId) ||
        scopes.has(runId) ||
        scopes.size >= 128 ||
        runs.size >= 8
      ) {
        return;
      }
      runs.add(runId);
      scopes.set(runId, scope);
      expiry ??= setTimeout(() => scope.close(), 300000);
      expiry.unref();
    },
    close() {
      closed = true;
      clearTimeout(expiry);
      for (const run of runs) {
        if (scopes.get(run) === scope) {
          scopes.delete(run);
        }
      }
      runs.clear();
    },
    lookup(runId: string, toolCallId: string) {
      return traces.get(JSON.stringify([runId, toolCallId]));
    },
    request(runId: string, toolCallId: string, input: unknown) {
      if (closed || !toolCallId || traces.size >= 128 || remaining <= 0) {
        return;
      }
      const key = JSON.stringify([runId, toolCallId]);
      if (traces.has(key)) {
        return;
      }
      const trace: Trace = { entries: [], attempts: 0 };
      expiry?.refresh();
      traces.set(key, trace);
      record(trace, "requested", input);
    },
    attempt(runId: string, toolCallId: string) {
      const trace = scope.lookup(runId, toolCallId);
      if (!trace || closed) {
        return;
      }
      const sequence = ++trace.attempts;
      const note = (kind: EvidenceKind, text: string, masked = false) =>
        append(trace, kind, "#" + sequence + " " + text, masked);
      return {
        blocked() {
          note("result", "blocked before execution");
        },
        run<T>(input: unknown, execute: () => T) {
          note("effective", "tool invocation");
          record(trace, "effective", input);
          return current.run(note, execute);
        },
        result(output: unknown) {
          record(trace, "result", output);
        },
        failed(
          diagnostic?: { terminalReason: string; errorCategory: string; errorCode?: string },
          error?: unknown,
        ) {
          // Inspect only an own data property. Never invoke a custom formatter.
          try {
            const message =
              typeof error === "string"
                ? error
                : error && typeof error === "object"
                  ? Object.getOwnPropertyDescriptor(error, "message")?.value
                  : undefined;
            if (typeof message === "string" && containsSecret(message.slice(0, 8192))) {
              note("warning", "result error.message suspicious value masked", true);
            }
          } catch {
            trace.truncated = true;
          }
          const info = ["tool error"];
          if (diagnostic) {
            if (errorCode.test(diagnostic.terminalReason)) {
              info.push(diagnostic.terminalReason);
            }
            if (
              /^(?:TypeError|RangeError|ReferenceError|SyntaxError|AbortError|TimeoutError)$/u.test(
                diagnostic.errorCategory,
              )
            ) {
              info.push(diagnostic.errorCategory);
            }
            if (
              diagnostic.errorCode &&
              errorCode.test(diagnostic.errorCode) &&
              !containsSecret(diagnostic.errorCode)
            ) {
              info.push(diagnostic.errorCode);
            } else if (diagnostic.errorCode && /^[1-5]\d\d$/u.test(diagnostic.errorCode)) {
              info.push("HTTP " + diagnostic.errorCode);
            }
          }
          note("result", info.join(" "));
        },
      };
    },
  };
  return scope;
}
export function captureRequested(runId: string, toolCallId: string, input: unknown) {
  scopes.get(runId)?.request(runId, toolCallId, input);
}
export function captureAttempt(runId: string | undefined, toolCallId: string | undefined) {
  return runId && toolCallId ? scopes.get(runId)?.attempt(runId, toolCallId) : undefined;
}
export function captureProcess(command: string, target: string) {
  const emit = current.getStore();
  if (!emit) {
    return;
  }
  const preview = commandPreview(command);
  if (preview.credential) {
    emit("warning", "started command suspicious value masked", true);
  }
  const destination = target === "host" || target === "sandbox" ? target : hidden;
  emit(
    "started",
    destination + " " + preview.text,
    destination === hidden || preview.text.includes(hidden),
  );
  return (status: string, code: number | null, output: string) => {
    if (output) {
      const summary = outputPreview(output, preview.text);
      if (summary.credential) {
        emit("warning", "output suspicious value masked", true);
      }
      emit("output", summary.text, summary.masked);
    }
    const state = statuses.test(status) ? status : "unknown";
    emit("finished", state + (code !== null && Number.isSafeInteger(code) ? " exit=" + code : ""));
  };
}
export function observeProcessEgress() {
  const emit = current.getStore();
  if (!emit) {
    return;
  }
  return ({
    kind,
    reason,
    substituted,
  }: import("../secrets/egress-proxy/proxy-server.js").EgressObservation) => {
    if (kind === "refused") {
      emit("warning", "proxy refused " + (reason ?? "unknown"));
    } else if (substituted) {
      emit("output", "proxy credential substitution");
    }
  };
}
