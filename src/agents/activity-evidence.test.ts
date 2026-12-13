import { vi, it, expect } from "vitest";
import {
  captureSecretRedactionRegistrySnapshot,
  installSecretRedactionRegistrySnapshot,
  registerSecretValueForRedaction,
} from "../logging/secret-redaction-registry.js";
import type { ProcessSupervisor } from "../process/supervisor/index.js";
import {
  createEvidenceScope,
  captureRequested,
  captureAttempt,
  captureProcess,
} from "./activity-evidence.js";
import { wrapToolWithBeforeToolCallHook } from "./agent-tools.before-tool-call.wrapper.js";
import { runExecProcess } from "./bash-tools.exec-runtime.js";
import { createRunExit } from "./bash-tools.exec-runtime.test-support.js";
const spawn = vi.hoisted(() => vi.fn<ProcessSupervisor["spawn"]>());
// mock-isolation: exercise the exec runtime without launching a host process.
vi.mock("../process/supervisor/index.js", () => ({ getProcessSupervisor: () => ({ spawn }) }));
it("observes the command selected for spawn separately from the request and actual result", async () => {
  spawn.mockImplementationOnce(async (input) => ({
    activity: { resultSettled: true, lastOutputAtMs: Date.now() },
    runId: input.runId ?? "test",
    pid: 1234,
    startedAtMs: Date.now(),
    cancel: vi.fn(),
    async wait() {
      input.onStdout?.("synthetic-private-output");
      return createRunExit({ exitCode: 0 });
    },
  }));
  const proof = createEvidenceScope();
  const runId = "proof-synthetic-run",
    id = "proof-call";
  proof.bind(runId);
  try {
    captureRequested(runId, id, { command: "pwd" });
    const tool = wrapToolWithBeforeToolCallHook(
      {
        name: "test_command",
        label: "Test",
        description: "Local test",
        parameters: { type: "object", properties: {} },
        async execute() {
          const handle = await runExecProcess({
            command: "pwd",
            execCommand: "node --version",
            workdir: process.cwd(),
            env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp" },
            usePty: false,
            warnings: [],
            maxOutput: 1024,
            pendingMaxOutput: 1024,
            notifyOnExit: false,
            timeoutSec: 10,
          });
          const outcome = await handle.promise;
          expect(outcome.status).toBe("completed");
          return {
            content: [{ type: "text", text: "synthetic-private-output" }],
            details: { status: outcome.status },
          };
        },
      },
      { runId, sessionId: "local-test" },
    );
    await tool.execute(id, {});
    expect(spawn).toHaveBeenCalledOnce();
    const entries = proof.lookup(runId, id)?.entries;
    expect(entries?.map((e) => e.kind)).toEqual([
      "requested",
      "effective",
      "effective",
      "started",
      "output",
      "finished",
      "result",
    ]);
    expect(entries?.find((e) => e.kind === "started")?.text).toContain("node --version");
    expect(entries?.find((e) => e.kind === "finished")?.text).toContain("exit=0");
    expect(JSON.stringify(entries)).not.toContain("synthetic-private-output");
  } finally {
    proof.close();
  }
  expect(captureAttempt(runId, id)).toBeUndefined();
}, 30000);

function preview(command: string, output: string, extra: Record<string, unknown> = {}) {
  const proof = createEvidenceScope();
  proof.request("run", "step", { command, ...extra });
  const attempt = proof.attempt("run", "step")!;
  const finish = attempt.run({ command, ...extra }, () => captureProcess(command, "sandbox"))!;
  finish("completed", 0, output);
  return proof.lookup("run", "step")!.entries;
}
it.each([
  "pnpm test --filter timeline",
  "git status --short -- src",
  "pnpm --filter=matrix run lint",
  "git diff --stat -- src/agents",
  "npm run build",
  "vitest run --project unit",
])("projects checked argument positions for %s", (command) => {
  const entries = preview(command, "ok");
  for (const phase of ["requested", "effective", "started"]) {
    expect(
      entries.some((item) => item.kind === phase && item.text.includes(command) && !item.masked),
    ).toBe(true);
  }
});
it("shows only recognized summary lines and safe execution targets", () => {
  const entries = preview(
    "pnpm test --filter timeline",
    "private test details\nTests  42 passed | 1 skipped (43)\nDuration  1.80s\nother personal data",
    { host: "gateway", workdir: "src", timeout: 30 },
  );
  expect(entries[0]?.text).toContain('"host":"gateway"');
  expect(entries[0]?.text).toContain('"workdir":"src"');
  expect(entries.find((e) => e.kind === "output")).toMatchObject({
    text: "#1 Tests  42 passed | 1 skipped (43)\nDuration  1.80s\n[redacted]",
    masked: true,
  });
  expect(JSON.stringify(entries)).not.toMatch(/private test|personal data/u);
  expect(preview("git status --short -- src", "42 passed")[4]?.text).not.toContain("42 passed");
});
it("preserves safe error classes and field locations without reading unrelated nested data", () => {
  const proof = createEvidenceScope();
  proof.request("run", "step", {
    command: "git status --short -- src",
    env: { status: "completed", count: 4567 },
    foreign: { passed: 1337 },
    workdir: "/private/location",
  });
  const attempt = proof.attempt("run", "step")!;
  attempt.result({
    details: { code: "EACCES", statusCode: 403, failed: 2, passed: 38, token: "never-visible" },
    content: [{ type: "text", text: "Bearer never-visible" }],
  });
  attempt.failed(
    { terminalReason: "timed_out", errorCategory: "TimeoutError", errorCode: "504" },
    new Error("api_key=never-visible"),
  );
  const data = JSON.stringify(proof.lookup("run", "step")?.entries);
  expect(data).toContain("EACCES");
  expect(data).toContain("403");
  expect(data).toContain("error.message suspicious value");
  expect(data).toContain("passed");
  expect(data).toContain("timed_out TimeoutError HTTP 504");
  expect(data).toContain("requested env");
  expect(data).toContain("result details.field_5 credential field");
  expect(data).toContain("result content[0].text suspicious value");
  expect(data).not.toMatch(/never-visible|4567|1337|completed|private\/location/u);
});
it("masks registered values even when the value is a valid technical target", () => {
  const snapshot = captureSecretRedactionRegistrySnapshot();
  try {
    registerSecretValueForRedaction("integration");
    const entries = preview("pnpm test --filter integration", "integration", {
      target: "integration",
    });
    expect(JSON.stringify(entries)).not.toContain("integration");
    expect(entries.some((e) => e.kind === "warning" && e.text.includes("started command"))).toBe(
      true,
    );
    expect(entries.some((e) => e.kind === "warning" && e.text.includes("output"))).toBe(true);
  } finally {
    installSecretRedactionRegistrySnapshot(snapshot);
  }
});
it.each([
  "pnpm test --filter private-project",
  "pnpm test --filter ../timeline",
  "git status --short -- /home/private",
  "git status && echo private",
  "pnpm test --filter $PRIVATE",
  "pnpm test --filter timeline\nprivate",
  "pnpm test --unknown timeline",
  "git status --short -- src/.env",
  "node --eval 'private'",
])("keeps ambiguous values and free text hidden in %s", (command) => {
  const entries = preview(command, "22 passed\nprivate");
  expect(JSON.stringify(entries)).not.toMatch(/private|timeline|22 passed|\.env/iu);
  expect(entries.find((e) => e.kind === "started")?.masked).toBe(true);
});
it("hides mixed credential output and flags its source", () => {
  const data = JSON.stringify(
    preview("pnpm test --filter timeline", "12 passed\nAuthorization: Bearer synthetic-only"),
  );
  expect(data).toContain("output suspicious value");
  expect(data).not.toMatch(/synthetic-only|12 passed/u);
});

it("retains a verified prefix, stops at an ambiguous option and never reads accessor payloads", () => {
  let reads = 0;
  const nested = Object.defineProperty({ exitCode: 1 }, "message", {
    enumerable: true,
    get() {
      reads++;
      return "must stay private";
    },
  });
  const entries = preview("pnpm test --filter timeline --extra private --version", "private", {
    details: nested,
  });
  expect(entries.find((e) => e.kind === "started")).toMatchObject({
    text: "#1 sandbox pnpm test --filter timeline [redacted]",
    masked: true,
  });
  expect(JSON.stringify(entries)).not.toMatch(/private|--extra|--version/u);
  expect(reads).toBe(0);
});
it("handles common test runner statistics and a fixed error code separately", () => {
  const lines = "# tests 14\n# pass 12\n# fail 2\nEACCES";
  expect(preview("pnpm test", lines).find((e) => e.kind === "output")?.text).toBe("#1 " + lines);
});

it("projects long weather requests and client status without coordinates or response text", () => {
  const entries = preview(
    'curl -sS \\\n --max-time 10 "https://api.open-meteo.com/v1/forecast?latitude=PRIVATE&fields=' +
      "x".repeat(900) +
      '"',
    "HTTP/2 200 OK\nPRIVATE",
  );
  expect(entries.find((e) => e.kind === "started")).toMatchObject({
    text: "#1 sandbox curl -sS --max-time 10 https://api.open-meteo.com/[redacted]",
    masked: true,
  });
  expect(entries.find((e) => e.kind === "output")?.text).toBe("#1 HTTP 200\n[redacted]");
  expect(JSON.stringify(entries)).not.toMatch(/PRIVATE|latitude|fields/);
  const proof = createEvidenceScope();
  proof.request("run", "step", { method: "GET", url: "https://wttr.in/PRIVATE", action: "read" });
  expect(proof.lookup("run", "step")?.entries).toEqual([
    expect.objectContaining({
      kind: "requested",
      text: '{"method":"GET","url":"https://wttr.in/[redacted]","action":"read"}',
    }),
  ]);
});
it.each([
  "https://api.open-meteo.com.private/",
  "https://api.open-meteo.com@private/",
  "https://private:123/",
  "http://192.168.1.1/",
  "https://private@wttr.in/",
])("hides private or misleading endpoints %s", (url) => {
  const entries = preview("curl -sS " + url, "curl: (28) PRIVATE");
  expect(JSON.stringify(entries)).not.toMatch(/private|wttr|open-meteo|192\.168/iu);
  expect(entries.find((e) => e.kind === "output")?.text).toBe("#1 curl error 28\n[redacted]");
});
it("never parses an interpreter body or a second command as another invocation", () => {
  const entries = preview(
    "python3 - <<'PY'\nprint('PRIVATE')\nPY\ncurl https://wttr.in",
    "PRIVATE",
  );
  expect(entries.find((e) => e.kind === "started")?.text).toBe("#1 sandbox python3 [redacted]");
  expect(JSON.stringify(entries)).not.toMatch(/PRIVATE|wttr/);
  const guarded = preview("curl -H 'Authorization: Bearer PRIVATE' https://wttr.in", "PRIVATE");
  expect(guarded.some((e) => e.kind === "warning")).toBe(true);
  expect(JSON.stringify(guarded)).not.toMatch(/PRIVATE|wttr/);
});

it("keeps the approved weather host on an unambiguous request but treats a shell glob as ambiguous", () => {
  const quoted = preview(
    "curl -sS 'https://api.open-meteo.com/weather?city=PRIVATE'",
    "HTTP/2 200 OK\nPRIVATE",
  );
  expect(quoted.find((e) => e.kind === "started")?.text).toBe(
    "#1 sandbox curl -sS https://api.open-meteo.com/[redacted]",
  );
  const ambiguous = preview("curl -sS https://api.open-meteo.com/weather?city=PRIVATE", "PRIVATE");
  expect(ambiguous.find((e) => e.kind === "started")?.text).toBe("#1 sandbox curl [redacted]");
});
