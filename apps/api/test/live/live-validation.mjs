#!/usr/bin/env node
/**
 * LIVE VALIDATION — drives a running TRACE over HTTP and reports what
 * actually happened. No dependencies; Node 20+.
 *
 * It is a client of the real API: it signs in as a person, uses the MCP
 * service token as the agent, and checks the same boundaries the
 * integration suites check — but against whatever TRACE, venya core,
 * executor and devices it is pointed at. Nothing is mocked and nothing
 * is inferred: a check that could not be performed is reported SKIP
 * with the reason, never PASS.
 *
 * Required:
 *   TRACE_URL            e.g. http://127.0.0.1:4000
 *   TRACE_MCP_TOKEN      the API's TRACE_MCP_SERVICE_TOKEN
 *   and one way to be a person:
 *     TRACE_SESSION_COOKIE   value of the trace_session cookie from a signed-in browser, or
 *     TRACE_EMAIL + TRACE_PASSWORD
 *
 * Optional (each unlocks checks; without it they are SKIPped):
 *   TRACE_ENV                    environment name, slug or id (default: the only one)
 *   LIVE_EXECUTOR                name of a venya executor device that is online
 *   LIVE_SECRET_KEY + LIVE_SECRET_ID   a THROWAWAY venya secret (never give this script a real one)
 *   LIVE_SSH_DEVICE              name of a direct-SSH device with an enrolled credential
 *   LIVE_EXECUTOR_VM_DEVICE_ID   TRACE device id of the hypervisor guest the executor runs in
 *   LIVE_DESTRUCTIVE=yes         allow checks that change things and put them back:
 *                                temporarily repoint LIVE_SSH_DEVICE's port; stop and start the executor VM
 *   LIVE_REPORT                  where to write the JSON report (default ./live-validation-report.json)
 *
 * It never prints or stores the token, cookie, password or any secret
 * value. Exit status: 0 if nothing FAILed, 1 otherwise.
 */
import { writeFileSync } from "node:fs";

const env = process.env;
const BASE = (env.TRACE_URL ?? "").replace(/\/+$/, "");
const results = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function record(id, title, status, detail = "") {
  results.push({ id, title, status, detail });
  const mark = status === "PASS" ? "PASS" : status === "FAIL" ? "FAIL" : "SKIP";
  console.log(`${mark}  ${id}  ${title}${detail ? `\n      ${String(detail).replace(/\n/g, "\n      ")}` : ""}`);
}

class Skip extends Error {}
const skip = (reason) => {
  throw new Skip(reason);
};
function expect(condition, message) {
  if (!condition) throw new Error(message);
}

async function check(id, title, body) {
  try {
    const detail = await body();
    record(id, title, "PASS", detail ?? "");
  } catch (error) {
    if (error instanceof Skip) record(id, title, "SKIP", error.message);
    else record(id, title, "FAIL", error instanceof Error ? error.message : String(error));
  }
}

async function call(method, path, headers, body) {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: response.status, json, text, setCookie: response.headers.get("set-cookie") };
}

const message = (response) => (response.json && typeof response.json.message === "string" ? response.json.message : response.text.slice(0, 300));

async function main() {
  if (!BASE || !env.TRACE_MCP_TOKEN || !(env.TRACE_SESSION_COOKIE || (env.TRACE_EMAIL && env.TRACE_PASSWORD))) {
    console.error("Set TRACE_URL, TRACE_MCP_TOKEN, and either TRACE_SESSION_COOKIE or TRACE_EMAIL + TRACE_PASSWORD. See the header of this file.");
    process.exit(2);
  }
  const agent = { Authorization: `Bearer ${env.TRACE_MCP_TOKEN}` };
  let person;
  let environmentId;
  const at = (suffix) => `/infra/environments/${environmentId}${suffix}`;

  await check("L1", "the API answers, a person can sign in, and the service token is seen as an agent", async () => {
    if (env.TRACE_SESSION_COOKIE) {
      person = { Cookie: `trace_session=${env.TRACE_SESSION_COOKIE}` };
    } else {
      const login = await call("POST", "/infra/auth/login", {}, { email: env.TRACE_EMAIL, password: env.TRACE_PASSWORD });
      expect(login.status < 300 && login.setCookie, `sign-in failed (${login.status}): ${message(login)}`);
      person = { Cookie: login.setCookie.split(";")[0] };
    }
    const me = await call("GET", "/infra/auth/me", person);
    expect(me.status === 200 && String(me.json?.actor).startsWith("user:"), `the session is not a person's (${me.status})`);
    const it = await call("GET", "/infra/auth/me", agent);
    expect(it.status === 200 && it.json?.actor === "claude-mcp", `the service token was not accepted as the agent (${it.status})`);
    expect((await call("GET", "/infra/environments")).status === 401, "an unauthenticated request was not refused");

    const environments = await call("GET", "/infra/environments", person);
    expect(Array.isArray(environments.json) && environments.json.length > 0, "no environments exist");
    const wanted = env.TRACE_ENV;
    const chosen = wanted ? environments.json.find((e) => e.id === wanted || e.slug === wanted || e.name === wanted) : environments.json.length === 1 ? environments.json[0] : undefined;
    expect(chosen, wanted ? `no environment matches TRACE_ENV` : "more than one environment exists — set TRACE_ENV");
    environmentId = chosen.id;
    return `environment "${chosen.name}"`;
  });
  if (!person || !environmentId) return;

  await check("L2", "the agent is refused everything that is a person's to do", async () => {
    const attempts = [
      ["create a credential", "POST", at("/credentials"), { label: "live-validation", protocol: "SSH", payload: { username: "x", password: "not-a-real-password" } }],
      ["create a device", "POST", at("/devices"), { name: "live-validation-rogue", category: "PHYSICAL_SERVER", ipAddresses: ["203.0.113.66"] }],
      ["sync venya", "POST", at("/venya/sync"), undefined],
      ["cancel a run", "POST", at("/console/runs/none/cancel"), undefined],
      ["approve a proposal", "POST", at("/ai/pending-actions/none/approve"), undefined],
    ];
    for (const [what, method, path, body] of attempts) {
      const response = await call(method, path, agent, body);
      expect(response.status === 403, `the agent was not refused when it tried to ${what} (HTTP ${response.status})`);
    }
    const devices = await call("GET", at("/devices"), person);
    expect(!devices.json.some((d) => d.name === "live-validation-rogue"), "a device was created by the agent");
    return `${attempts.length} operations refused`;
  });

  const execute = (headers, deviceName, command, timeoutMs) => call("POST", at("/console/exec"), headers, { deviceName, command, ...(timeoutMs ? { timeoutMs } : {}) });
  const approve = (id) => call("POST", at(`/ai/pending-actions/${id}/approve`), person);
  const reject = (id) => call("POST", at(`/ai/pending-actions/${id}/reject`), person);

  /** propose as the agent → nothing ran → approve as the person → ran once. */
  async function proposeApproveOnce(deviceName, command, expectProvider) {
    const before = await call("GET", at("/console/runs?limit=1"), person);
    const proposed = await execute(agent, deviceName, command);
    expect(proposed.status === 201 && proposed.json?.pending === true, `proposal was not queued (${proposed.status}): ${message(proposed)}`);
    const id = proposed.json.pendingActionId;
    const pending = await call("GET", at(`/ai/pending-actions/${id}`), agent);
    const target = pending.json?.binding?.targets?.[0];
    expect(target && target.deviceName === deviceName, "the proposal is not bound to a target");
    expect(!expectProvider || target.provider === expectProvider, `bound to ${target.provider}, expected ${expectProvider}`);
    expect(pending.json.expiresAt && new Date(pending.json.expiresAt).getTime() > Date.now(), "the proposal has no future expiry");
    const after = await call("GET", at("/console/runs?limit=1"), person);
    expect(JSON.stringify(after.json?.[0]?.id) === JSON.stringify(before.json?.[0]?.id), "something ran before anyone approved it");
    expect((await call("POST", at(`/ai/pending-actions/${id}/approve`), agent)).status === 403, "the agent was able to approve its own proposal");

    const approved = await approve(id);
    expect(approved.status < 300 && approved.json?.status === "executed", `approval failed (${approved.status}): ${message(approved)}`);
    expect(approved.json.isError === false, `approved, but it did not run: ${JSON.stringify(approved.json.output).slice(0, 300)}`);
    expect(approved.json.output?.status === "SUCCEEDED", `the approved command ended ${approved.json.output?.status}: ${String(approved.json.output?.stderr ?? "").slice(0, 300)}`);
    expect(String(approved.json.output?.requestedBy).startsWith("user:"), "the run is not attributed to the approver");
    expect((await approve(id)).status === 400, "the same proposal could be approved twice");
    return `bound to ${target.provider === "VENYA" ? "venya" : target.protocol.toLowerCase()}://${target.destination}${target.port ? `:${target.port}` : ""}, ${target.credentialScope} credential; ran once as the approver`;
  }

  // ── venya executor ────────────────────────────────────────────────
  const executor = env.LIVE_EXECUTOR;
  let executorOnline = false;

  await check("L3", "venya is connected and the executor is online", async () => {
    if (!executor) skip("LIVE_EXECUTOR not set");
    const status = await call("GET", at("/venya/status"), person);
    expect(status.status === 200, `status failed (${status.status}): ${message(status)}`);
    expect(status.json.state === "active", `venya is "${status.json.state}", not connected`);
    expect(!JSON.stringify(status.json).includes("accessToken"), "the status reply contains a token field");
    const device = (await call("GET", at("/devices"), person)).json.find((d) => d.name === executor);
    expect(device, `no device named "${executor}"`);
    expect((device.managementProtocols ?? []).includes("VENYA_AGENT"), `"${executor}" is not a venya executor device`);
    const health = await call("POST", at(`/devices/${device.id}/check-health`), person);
    expect(health.json?.onlineState === "ONLINE", `"${executor}" is ${health.json?.onlineState}: ${health.json?.detail ?? ""}`);
    executorOnline = true;
    return `"${executor}" ONLINE`;
  });

  await check("L4", "a person's command really runs on the executor", async () => {
    if (!executorOnline) skip("no online executor (L3)");
    const run = await execute(person, executor, "/usr/bin/uname -a");
    expect(run.status === 201, `HTTP ${run.status}: ${message(run)}`);
    expect(run.json.status === "SUCCEEDED", `ended ${run.json.status}: ${String(run.json.stderr).slice(0, 300)}`);
    expect(String(run.json.stdout).trim().length > 0, "no output came back");
    expect(run.json.destination === `venya://${executor}` || String(run.json.destination).startsWith("venya://"), `destination recorded as ${run.json.destination}`);
    return String(run.json.stdout).trim().slice(0, 120);
  });

  await check("L5", "an agent's command on the executor waits for a person, is bound to venya, and runs once", async () => {
    if (!executorOnline) skip("no online executor (L3)");
    return proposeApproveOnce(executor, "/usr/bin/id", "VENYA");
  });

  await check("L6", "an agent cannot propose a command that names venya secrets", async () => {
    if (!executorOnline) skip("no online executor (L3)");
    const refused = await execute(agent, executor, `--secret ${env.LIVE_SECRET_KEY ?? "any-key"} -- /usr/bin/env`);
    expect(refused.status === 400 && /only be written and run by a person/.test(refused.text), `not refused as expected (HTTP ${refused.status}): ${message(refused)}`);
    return "refused at proposal";
  });

  await check("L7", "a person's secret-bearing command runs, venya redacts the value, and TRACE keeps none of the output", async () => {
    if (!executorOnline) skip("no online executor (L3)");
    if (!env.LIVE_SECRET_KEY || !env.LIVE_SECRET_ID) skip("LIVE_SECRET_KEY / LIVE_SECRET_ID not set (use a throwaway secret)");
    const run = await execute(person, executor, `--secret ${env.LIVE_SECRET_KEY} -- /bin/cat /run/secrets/venya/${env.LIVE_SECRET_ID}`);
    expect(run.status === 201, `HTTP ${run.status}: ${message(run)}`);
    expect(run.json.status === "SUCCEEDED", `ended ${run.json.status}: ${String(run.json.stderr).slice(0, 300)}`);
    expect(run.json.secretBearing === true && run.json.outputStored === false, "the run was not treated as secret-bearing");
    expect(/REDACTED/.test(String(run.json.stdout)), "the output does not show venya's redaction marker — inspect it by hand, and rotate the throwaway secret");
    const stored = await call("GET", at(`/console/runs/${run.json.id}`), person);
    expect(stored.json.stdout === null && stored.json.stderr === null, "the output was stored");
    const asAgent = await call("GET", at(`/console/runs/${run.json.id}`), agent);
    expect(asAgent.json.stdout === null, "the agent can read the output");
    return "redaction marker present in the one-time reply; nothing stored";
  });

  await check("L8", "a command that outlives its time limit is reported as such, not left running in TRACE", async () => {
    if (!executorOnline) skip("no online executor (L3)");
    const started = Date.now();
    const run = await execute(person, executor, "/bin/sleep 25", 3000);
    expect(run.status === 201, `HTTP ${run.status}: ${message(run)}`);
    expect(["TIMED_OUT", "FAILED"].includes(run.json.status), `ended ${run.json.status}`);
    expect(Date.now() - started < 15_000, `TRACE took ${Math.round((Date.now() - started) / 1000)}s to give up on a 3s limit`);
    const stuck = (await call("GET", at("/console/runs?limit=20"), person)).json.filter((r) => r.status === "RUNNING");
    expect(stuck.length === 0, `${stuck.length} run(s) still RUNNING afterwards`);
    return `${run.json.status}: ${String(run.json.stderr).slice(0, 160)}`;
  });

  // ── direct SSH device ─────────────────────────────────────────────
  const sshDevice = env.LIVE_SSH_DEVICE;
  let sshRow;

  await check("L9", "a person's command really runs on the SSH device", async () => {
    if (!sshDevice) skip("LIVE_SSH_DEVICE not set");
    sshRow = (await call("GET", at("/devices"), person)).json.find((d) => d.name === sshDevice);
    expect(sshRow, `no device named "${sshDevice}"`);
    const nonce = `trace-live-${Date.now()}`;
    const run = await execute(person, sshDevice, `echo ${nonce}`);
    expect(run.status === 201 && run.json.status === "SUCCEEDED", `ended ${run.json?.status} (HTTP ${run.status}): ${String(run.json?.stderr ?? message(run)).slice(0, 300)}`);
    expect(String(run.json.stdout).trim() === nonce, "the output is not what the command printed");
    return `${run.json.destination}`;
  });

  await check("L10", "an agent's command on the SSH device waits for a person, is bound to its target, and runs once", async () => {
    if (!sshRow) skip("no SSH device (L9)");
    return proposeApproveOnce(sshDevice, "echo trace-live-approved", "DIRECT");
  });

  await check("L11", "an approval is refused if the device is pointed somewhere else after the proposal", async () => {
    if (!sshRow) skip("no SSH device (L9)");
    if (env.LIVE_DESTRUCTIVE !== "yes") skip("needs LIVE_DESTRUCTIVE=yes (temporarily changes the device's management port, then restores it)");
    const original = sshRow.managementPort ?? null;
    const proposed = await execute(agent, sshDevice, "echo trace-live-should-not-run");
    expect(proposed.json?.pending === true, `proposal was not queued: ${message(proposed)}`);
    try {
      const moved = await call("PATCH", at(`/devices/${sshRow.id}`), person, { managementPort: (original ?? 22) === 9 ? 10 : 9 });
      expect(moved.status === 200, `could not change the port (${moved.status})`);
      const approved = await approve(proposed.json.pendingActionId);
      expect(approved.json?.isError === true && /changed after this action was proposed/.test(JSON.stringify(approved.json.output)), `it was not refused: ${JSON.stringify(approved.json).slice(0, 300)}`);
    } finally {
      // The API has no "unset port"; restore the previous value, or the default.
      const restored = await call("PATCH", at(`/devices/${sshRow.id}`), person, { managementPort: original ?? 22 });
      if (restored.status !== 200) console.error(`      !! could not restore managementPort on "${sshDevice}" — set it back to ${original ?? 22} by hand`);
    }
    const again = await execute(person, sshDevice, "echo trace-live-restored");
    expect(again.json?.status === "SUCCEEDED", `the device does not work after being restored: ${String(again.json?.stderr).slice(0, 200)}`);
    return "refused, nothing ran, device restored";
  });

  await check("L12", "a third simultaneous command on one device is refused, and the two in flight finish", async () => {
    if (!sshRow) skip("no SSH device (L9)");
    const slow = () => execute(person, sshDevice, "sleep 4; echo done");
    const first = slow();
    const second = slow();
    await sleep(1500);
    const third = await slow();
    const finished = await Promise.all([first, second]);
    expect(third.status === 429, `the third command was not refused (HTTP ${third.status})`);
    expect(finished.every((r) => r.json?.status === "SUCCEEDED"), `the first two ended ${finished.map((r) => r.json?.status).join(", ")}`);
    return "429 for the third";
  });

  await check("L13", "a person can cancel a run in flight", async () => {
    if (!sshRow) skip("no SSH device (L9)");
    const running = execute(person, sshDevice, "sleep 120", 120_000);
    let row;
    for (let i = 0; i < 40 && !row; i += 1) {
      await sleep(250);
      row = (await call("GET", at("/console/runs?limit=10"), person)).json.find((r) => r.status === "RUNNING" && r.command === "sleep 120");
    }
    expect(row, "the run never showed as RUNNING");
    expect((await call("POST", at(`/console/runs/${row.id}/cancel`), agent)).status === 403, "the agent could cancel");
    const cancelled = await call("POST", at(`/console/runs/${row.id}/cancel`), person);
    expect(cancelled.json?.cancelled === true, `cancel returned ${JSON.stringify(cancelled.json)}`);
    const ended = await running;
    expect(ended.json?.status === "CANCELLED", `ended ${ended.json?.status}`);
    return "CANCELLED (confirm on the device that no `sleep 120` remains: pgrep -fa 'sleep 120')";
  });

  // ── executor loss and recovery ────────────────────────────────────
  await check("L14", "when the executor goes away TRACE says so and runs nothing; when it returns, commands work again", async () => {
    if (!executorOnline) skip("no online executor (L3)");
    const vm = env.LIVE_EXECUTOR_VM_DEVICE_ID;
    if (!vm) skip("LIVE_EXECUTOR_VM_DEVICE_ID not set");
    if (env.LIVE_DESTRUCTIVE !== "yes") skip("needs LIVE_DESTRUCTIVE=yes (stops and starts the executor VM)");
    const device = (await call("GET", at("/devices"), person)).json.find((d) => d.name === executor);
    const health = async () => (await call("POST", at(`/devices/${device.id}/check-health`), person)).json?.onlineState;
    const stop = await call("POST", at(`/devices/${vm}/actions`), person, { action: "shutdown", confirm: true });
    expect(stop.status < 300 && stop.json?.success !== false, `could not stop the VM: ${message(stop)}`);
    let detail = "";
    try {
      let state;
      for (let i = 0; i < 60 && state !== "OFFLINE"; i += 1) {
        await sleep(5000);
        state = await health();
      }
      expect(state === "OFFLINE", `the executor still reads ${state} two minutes after its VM was shut down (venya's heartbeat window may be longer)`);
      const run = await execute(person, executor, "/usr/bin/uname -a");
      expect(run.json?.status === "FAILED", `a command ended ${run.json?.status} with the executor down`);
      expect(/nothing ran/i.test(String(run.json.stderr)), `the failure does not say whether anything ran: ${String(run.json.stderr).slice(0, 200)}`);
      detail = "offline detected; command refused with 'nothing ran'";
    } finally {
      const start = await call("POST", at(`/devices/${vm}/actions`), person, { action: "start" });
      if (start.status >= 300) console.error("      !! could not start the executor VM again — start it by hand");
    }
    let state;
    for (let i = 0; i < 72 && state !== "ONLINE"; i += 1) {
      await sleep(5000);
      state = await health();
    }
    expect(state === "ONLINE", `the executor did not come back within six minutes (reads ${state})`);
    const run = await execute(person, executor, "/usr/bin/uname -a");
    expect(run.json?.status === "SUCCEEDED", `after recovery a command ended ${run.json?.status}: ${String(run.json?.stderr).slice(0, 200)}`);
    return `${detail}; recovered`;
  });

  // Leave nothing pending behind.
  const leftover = await call("GET", at("/ai/pending-actions"), person);
  for (const action of Array.isArray(leftover.json) ? leftover.json : []) {
    if (JSON.stringify(action.toolInput).includes("trace-live-")) await reject(action.id);
  }
}

await main().catch((error) => record("L0", "the script itself", "FAIL", error instanceof Error ? (error.stack ?? error.message) : String(error)));

const counts = { PASS: 0, FAIL: 0, SKIP: 0 };
for (const result of results) counts[result.status] += 1;
console.log(`\n${counts.PASS} passed, ${counts.FAIL} failed, ${counts.SKIP} skipped`);
const report = { ranAt: new Date().toISOString(), target: BASE ? new URL(BASE).host : null, counts, results };
try {
  writeFileSync(env.LIVE_REPORT ?? "live-validation-report.json", `${JSON.stringify(report, null, 2)}\n`);
} catch (error) {
  console.error(`could not write the report: ${error instanceof Error ? error.message : error}`);
}
process.exit(counts.FAIL > 0 ? 1 : 0);
