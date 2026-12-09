// End-to-end run of the installed Windows app on a clean machine (Requirement 17.4), CPU only, no person in front:
// first-run setup through the setup window's own API (Chrome DevTools Protocol), the models the CPU recommendation
// plans, the synthetic two-voice recording through upload -> transcription -> speakers -> summary, `Sauri.exe --quit`,
// then no process left, PostgreSQL stopped cleanly and a silent uninstall that removes the install folder.
// Prints a JSON report (stages and timings) and appends it to $GITHUB_STEP_SUMMARY; exits 1 at the first failure.
//
// Environment:
//   SAURI_E2E_APP              the installed executable (default %LOCALAPPDATA%\Programs\Sauri\Sauri.exe)
//   SAURI_E2E_FIXTURE          the synthetic recording (backend/tests/diar_engine/fixtures/two-voices-es.opus)
//   SAURI_E2E_DIAR_COMPONENT   optional: a speaker component folder to place by hand (one not published yet);
//                              without it the app downloads the published one, as a person's install does
//   SAURI_E2E_CUDA_STANDIN     optional: the CUDA stand-in (desktop/scripts/cuda-standin) laid out as the CUDA
//                              component; the run then checks that whisper.cpp and llama.cpp load it from there
//   SAURI_E2E_HOME             an empty folder used as the app's home (SAURI_DESKTOP_HOME)
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const HOME = path.resolve(must("SAURI_E2E_HOME"));
const FIXTURE = must("SAURI_E2E_FIXTURE");
const DIAR = process.env.SAURI_E2E_DIAR_COMPONENT;
const DIAR_COMPONENT = "diar-runtime-windows-x64";
const CUDA_STANDIN = process.env.SAURI_E2E_CUDA_STANDIN;
const LOCAL_APP_DATA = process.env.LOCALAPPDATA ?? path.join(process.env.USERPROFILE ?? "", "AppData", "Local");
const APP = path.resolve(process.env.SAURI_E2E_APP ?? path.join(LOCAL_APP_DATA, "Programs", "Sauri", "Sauri.exe"));
const INSTALL_DIR = path.dirname(APP);
const UNINSTALLER = path.join(INSTALL_DIR, "Uninstall Sauri.exe");
// With a test home the app keeps its data in <home>\AppData\Local\Sauri (platform/win.ts appPaths).
const TEST_LOCAL = path.join(HOME, "AppData", "Local");
const DATA_DIR = path.join(TEST_LOCAL, "Sauri");
const FOLDERS = {
  recordings: path.join(HOME, "Sauri", "Recordings"),
  database: path.join(HOME, "Sauri", "Database"),
  models: path.join(HOME, "Sauri", "Models"),
};
const API = "http://127.0.0.1:41750";
const DEVTOOLS_PORT = 9333;
// What the CPU recommendation must plan for transcription when there is no usable graphics card (design P10).
const CPU_TRANSCRIPTION = ["whisper-small-q5_1", "silero-vad-v6.2.0"];
const SUMMARY_MODEL = "qwen3.5-4b-q4_k_m";
const EXPECTED_SPEAKERS = 2;
const PATH_BUDGET = 200;

const report = { stages: {}, started: new Date().toISOString() };
const started = Date.now();
let app;

function must(name) {
  const value = process.env[name];
  if (!value) throw new Error(`set ${name}`);
  return value;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const appEnv = () => ({ ...process.env, SAURI_DESKTOP_HOME: HOME });

async function stage(name, run) {
  const t0 = Date.now();
  console.log(`--- ${name}`);
  const detail = await run();
  report.stages[name] = { seconds: Math.round((Date.now() - t0) / 100) / 10, ...(detail ?? {}) };
  console.log(`    ok (${report.stages[name].seconds} s)${detail ? ` ${JSON.stringify(detail)}` : ""}`);
}

async function waitFor(what, timeoutMs, probe, everyMs = 2000, { appMustRun = true } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let value;
    try {
      value = await probe();
    } catch (error) {
      if (error?.fatal) throw error;
      value = undefined;
    }
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    if (appMustRun && app && app.exitCode !== null) throw new Error(`the app exited (${app.exitCode})`);
    await sleep(everyMs);
  }
}

// --- the machine, through PowerShell -------------------------------------------------------------------------------

function powershell(script) {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" }).trim();
}

/** Processes whose executable lives under the install folder (the runtime is inside it: resources\runtime). */
function processesUnder(dir) {
  const quoted = dir.replaceAll("'", "''");
  const out = powershell(
    `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and ` +
      `$_.ExecutablePath.StartsWith('${quoted}\\', [StringComparison]::OrdinalIgnoreCase) } | ` +
      `ForEach-Object { "$($_.ProcessId) $($_.ExecutablePath)" }`,
  );
  return out ? out.split(/\r?\n/) : [];
}

/** Total bytes, file count and the longest path measured from the given root (as %LOCALAPPDATA% would be). */
function measure(dir, root) {
  let bytes = 0;
  let files = 0;
  let longest = "";
  (function walk(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        bytes += fs.statSync(full).size;
        files += 1;
        const rel = path.relative(root, full);
        if (rel.length > longest.length) longest = rel;
      }
    }
  })(dir);
  return { megabytes: Math.round(bytes / 1e5) / 10, files, longest_path: longest, longest_path_length: longest.length };
}

// --- the setup window, through the DevTools protocol ---------------------------------------------------------------

async function evaluateInSetup(expression) {
  const targets = await (await fetch(`http://127.0.0.1:${DEVTOOLS_PORT}/json/list`)).json();
  const setup = targets.find((target) => target.type === "page" && target.url.startsWith("file:") && target.url.includes("setup"));
  if (!setup) return undefined;
  const socket = new WebSocket(setup.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  const answer = new Promise((resolve, reject) => {
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== 1) return;
      if (message.result?.exceptionDetails) reject(new Error(message.result.exceptionDetails.text));
      else resolve(message.result?.result?.value);
    };
  });
  socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
  try {
    return await answer;
  } finally {
    socket.close();
  }
}

// --- the app's API, as a local script is allowed to call it --------------------------------------------------------

let token = "";
async function api(method, route, body) {
  const headers = { Authorization: `Bearer ${token}`, "Sec-Fetch-Site": "none" };
  let payload;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const response = await fetch(`${API}${route}`, { method, headers, body: payload });
  const text = await response.text();
  const value = text ? JSON.parse(text) : null;
  if (!response.ok) throw Object.assign(new Error(`${method} ${route} -> ${response.status} ${text.slice(0, 300)}`), { status: response.status });
  return value;
}

async function installModel(id) {
  const listing = await api("GET", "/api/v1/engines/local/models");
  const model = listing.models.find((item) => item.id === id);
  if (!model) throw new Error(`the catalog has no ${id}`);
  if (model.state === "installed") return { already: true };
  // The welcome page may start its own install at any moment: wait for that job, then ask again.
  const job = await api("POST", `/api/v1/engines/local/models/${encodeURIComponent(id)}/install`).catch(async (error) => {
    if (error.status !== 409 || !error.message.includes("job_active")) throw error;
    await waitFor("the welcome page's install", 40 * 60_000, async () => !(await api("GET", "/api/v1/engines/local/models")).active_job, 5000);
    return null;
  });
  if (job === null) return installModel(id);
  const done = await waitFor(`install of ${id}`, 40 * 60_000, async () => {
    const state = await api("GET", `/api/v1/engines/local/jobs/${encodeURIComponent(job.id)}`);
    return state.state === "running" || state.state === "queued" ? undefined : state;
  }, 5000);
  if (done.state !== "done") throw new Error(`install of ${id} ended ${done.state} (${done.error ?? ""})`);
  return { bytes: done.bytes_done };
}

async function main() {
  const log = fs.openSync(path.join(HOME, "app.log"), "a");
  if (!fs.existsSync(APP)) throw new Error(`Sauri is not installed at ${APP}`);
  report.install_dir = INSTALL_DIR;

  await stage("measure the installation", async () => {
    const installed = measure(INSTALL_DIR, LOCAL_APP_DATA);
    if (installed.longest_path_length > PATH_BUDGET) {
      throw new Error(`the longest installed path has ${installed.longest_path_length} characters: ${installed.longest_path}`);
    }
    const torch = fs.readdirSync(INSTALL_DIR, { recursive: true }).find((rel) =>
      /(^|[\\/])(components[\\/][^\\/]+|site-packages)[\\/]torch(-[^\\/]*)?([\\/]|$)/i.test(rel),
    );
    if (torch) throw new Error(`the installation contains torch: ${torch}`);
    return { installed };
  });

  await stage("start the installed app", async () => {
    app = spawn(APP, [`--remote-debugging-port=${DEVTOOLS_PORT}`], { env: appEnv(), stdio: ["ignore", log, log] });
    await waitFor("the setup window", 180_000, () => evaluateInSetup("typeof sauriSetup === 'object'"));
  });

  await stage("first-run setup", async () => {
    const result = await evaluateInSetup(`(async () => {
      const named = await sauriSetup.saveName("CI");
      if (!named.ok) return { ok: false, step: "name" };
      return await sauriSetup.finish(${JSON.stringify(FOLDERS)});
    })()`);
    if (!result?.ok) throw new Error(`setup did not finish: ${JSON.stringify(result)}`);
    const tokenFile = path.join(DATA_DIR, "secrets", "local_token");
    token = await waitFor("the local token", 60_000, () => fs.readFileSync(tokenFile, "utf8").trim() || undefined);
    await waitFor("the API", 180_000, async () => (await fetch(`${API}/health`)).ok);
  });

  if (DIAR) {
    await stage("place an unpublished speaker component", async () => {
      const target = path.join(DATA_DIR, "components", "diar");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.cpSync(DIAR, target, { recursive: true });
    });
  }

  if (CUDA_STANDIN) {
    await stage("place the CUDA stand-in as the CUDA component", async () => {
      const target = path.join(DATA_DIR, "components", "cuda");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.cpSync(CUDA_STANDIN, target, { recursive: true });
    });
  }

  await stage("install the recommended models", async () => {
    // The welcome page installs what the host recommends on its own; wait for that job, then finish its plan.
    await waitFor("the welcome page's install", 40 * 60_000, async () => !(await api("GET", "/api/v1/engines/local/models")).active_job, 5000);
    const listing = await api("GET", "/api/v1/engines/local/models");
    const plan = listing.setup_plan ?? Object.values(listing.recommendations).flatMap((rec) => (rec?.model_id ? [rec.model_id] : []));
    const recommended = Object.fromEntries(Object.entries(listing.recommendations).map(([process, rec]) => [process, rec?.model_id ?? null]));
    // Without a usable graphics card transcription must fall back to Whisper small with its voice detector.
    const missing = CPU_TRANSCRIPTION.filter((id) => !plan.includes(id));
    if (missing.length > 0) throw new Error(`the CPU plan lacks ${missing.join(", ")}: ${JSON.stringify({ plan, recommended })}`);
    const sizes = {};
    // The speaker component comes from its GitHub release, checked against the catalog like any download.
    const ids = DIAR ? [...CPU_TRANSCRIPTION, SUMMARY_MODEL] : [...CPU_TRANSCRIPTION, SUMMARY_MODEL, DIAR_COMPONENT];
    for (const id of ids) sizes[id] = await installModel(id);
    const component = measure(path.join(DATA_DIR, "components", "diar"), TEST_LOCAL);
    if (component.longest_path_length > PATH_BUDGET) {
      throw new Error(`the longest component path has ${component.longest_path_length} characters: ${component.longest_path}`);
    }
    // The summary runs on the small model whatever this runner's memory makes the host recommend.
    // The welcome page (WelcomeView) assigns the processes too: two first writes at once leave one with a 409.
    const assign = () => api("PUT", "/api/v1/engines/processes/summary", { provider_id: null, model: `local:${SUMMARY_MODEL}`, local_fallback: true });
    await assign().catch(async (error) => {
      if (error.status !== 409) throw error;
      await sleep(2000);
      await assign();
    });
    return { plan, recommended, sizes, component };
  });

  await stage("engines running", async () => {
    let last = {};
    const engines = await waitFor("asr, diar and llm", 15 * 60_000, async () => {
      const status = await api("GET", "/api/v1/engines/status");
      last = Object.fromEntries(status.engines.map((engine) => [engine.id, engine.state]));
      return ["asr", "diar", "llm"].every((id) => last[id] === "running") ? last : undefined;
    }, 5000).catch((error) => {
      throw new Error(`${error.message}; last states ${JSON.stringify(last)} (see desktop.log for why)`);
    });
    return { engines };
  });

  await stage("crash, then start again with the server left running", async () => {
    // A crash ends Sauri and the processes in its job (the watcher, the API, the engines), not PostgreSQL, which pg_ctl
    // started outside it. The next start must take that server back, not stop at "another program on its port".
    const pgCtl = path.join(INSTALL_DIR, "resources", "runtime", "pg", "bin", "pg_ctl.exe");
    const pgdata = path.join(FOLDERS.database, "pgdata");
    const postmaster = () => Number(fs.readFileSync(path.join(pgdata, "postmaster.pid"), "utf8").split(/\r?\n/)[0]);
    const left = postmaster();
    const exited = new Promise((resolve) => app.once("exit", resolve));
    execFileSync("taskkill.exe", ["/F", "/PID", String(app.pid)], { stdio: "ignore", windowsHide: true });
    await exited;
    const stillRunning = spawnSync(pgCtl, ["status", "-D", pgdata], { windowsHide: true }).status === 0;
    if (!stillRunning) throw new Error("the server did not outlive the crash; this stage tests nothing");
    app = spawn(APP, [`--remote-debugging-port=${DEVTOOLS_PORT}`], { env: appEnv(), stdio: ["ignore", log, log] });
    await waitFor("the API after the restart", 180_000, async () => (await fetch(`${API}/health`)).ok);
    const engines = await waitFor("asr, diar and llm after the restart", 15 * 60_000, async () => {
      const status = await api("GET", "/api/v1/engines/status");
      const states = Object.fromEntries(status.engines.map((engine) => [engine.id, engine.state]));
      return ["asr", "diar", "llm"].every((id) => states[id] === "running") ? states : undefined;
    }, 5000);
    const fresh = postmaster();
    if (fresh === left) {
      // The watcher's own lines say what it decided about the server it found.
      const lines = (name) => {
        const file = path.join(DATA_DIR, "logs", name);
        return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/) : [];
      };
      const watcher = lines("postgres.log").filter((line) => line.includes("pg-watch") || line.includes("postgres")).slice(-30);
      const desktop = lines("desktop.log").filter((line) => line.includes("postgres")).slice(-15);
      throw new Error(`the server left behind (PID ${left}) was not replaced by a fresh start\n${[...watcher, ...desktop].join("\n")}`);
    }
    return { left_behind_pid: left, fresh_pid: fresh, engines };
  });

  const meetingId = `e2e-${Date.now()}`;
  await stage("upload the synthetic recording", async () => {
    const form = new FormData();
    form.append("audio", new Blob([fs.readFileSync(FIXTURE)], { type: "audio/ogg" }), path.basename(FIXTURE));
    form.append("data", JSON.stringify({
      meeting_id: meetingId,
      idempotency_key: meetingId,
      capture_origin: "web_upload",
      duration_seconds: 72,
      video_presence: "absent",
      language: "es",
    }));
    const answer = await api("POST", "/api/v1/ingestion/upload", form);
    return { state: answer.state };
  });

  await stage("transcription and speakers", async () => {
    const meeting = await waitFor("the meeting to finish processing", 45 * 60_000, async () => {
      const value = await api("GET", `/api/v1/meetings/${meetingId}`);
      if (value.process_state === "failed") throw Object.assign(new Error(`processing failed: ${value.failure_cause}`), { fatal: true });
      return value.process_state === "completed" ? value : undefined;
    }, 5000);
    const transcript = await api("GET", `/api/v1/meetings/${meetingId}/transcript`);
    const tokens = JSON.stringify(transcript).split(/\s+/).length;
    // The meeting counts as completed once its transcript is; speakers come from a separate job that may still run,
    // and their endpoint answers 404 until a completed diarization exists.
    const diarization = await waitFor("the speakers", 20 * 60_000, () => api("GET", `/api/v1/meetings/${meetingId}/diarization`), 5000);
    if (diarization.speaker_count !== EXPECTED_SPEAKERS) {
      throw new Error(`expected ${EXPECTED_SPEAKERS} speakers, got ${diarization.speaker_count}`);
    }
    return { process_state: meeting.process_state, speakers: diarization.speaker_count, transcript_tokens: tokens };
  });

  await stage("summary with the small local model", async () => {
    let latest = await waitFor("a summary request", 120_000, () => api("GET", `/api/v1/meetings/${meetingId}/summary-requests/latest`))
      .catch(() => null);
    if (!latest) latest = await api("POST", `/api/v1/meetings/${meetingId}/summary-requests`, {});
    const final = await waitFor("the summary", 60 * 60_000, async () => {
      const value = await api("GET", `/api/v1/meetings/${meetingId}/summary-requests/latest`);
      return value.status === "succeeded" || value.status === "failed" ? value : undefined;
    }, 10_000);
    if (final.status !== "succeeded") throw new Error(`the summary failed: ${JSON.stringify(final).slice(0, 300)}`);
    const summary = await api("GET", `/api/v1/meetings/${meetingId}/summary`);
    if (!summary || JSON.stringify(summary).length < 200) throw new Error("the summary is empty");
    return { characters: JSON.stringify(summary).length };
  });

  if (CUDA_STANDIN) {
    await stage("whisper.cpp and llama.cpp load the CUDA component before Vulkan", async () => {
      // The stand-in's runtime library writes loaded-by-<program>.txt beside itself each time a program loads it.
      const root = path.join(DATA_DIR, "components", "cuda");
      const expected = { "whisper-cli.exe": "whisper", "llama-server.exe": "llama" };
      const found = {};
      for (const [program, backend] of Object.entries(expected)) {
        const marker = path.join(root, `loaded-by-${program}.txt`);
        if (!fs.existsSync(marker)) throw new Error(`${program} never loaded the CUDA component (no ${path.basename(marker)})`);
        const fields = Object.fromEntries(fs.readFileSync(marker, "utf8").trim().split(/\r?\n/).map((line) => line.split("=")));
        if (fields.backend !== backend) throw new Error(`${program} loaded the ${fields.backend} backend, not the ${backend} one`);
        if (fields.vulkan_first !== "0") throw new Error(`${program} loaded Vulkan before CUDA, so CUDA would never be chosen`);
        found[program] = fields;
      }
      return { found };
    });
  }

  await stage("quit with Sauri.exe --quit", async () => {
    // A second instance with the same home reaches the running one through the single-instance lock.
    const asked = spawnSync(APP, ["--quit"], { env: appEnv(), stdio: "ignore", timeout: 60_000 });
    if (asked.error) throw asked.error;
    await waitFor("the app to exit", 180_000, () => app.exitCode !== null, 1000, { appMustRun: false });
    let left = [];
    await waitFor("every process of the installation to end", 60_000, () => (left = processesUnder(INSTALL_DIR)).length === 0, 2000, {
      appMustRun: false,
    }).catch(() => {
      throw new Error(`processes left behind:\n${left.join("\n")}`);
    });
    // PostgreSQL removes its pid file only after a clean shutdown.
    const pidFile = path.join(FOLDERS.database, "pgdata", "postmaster.pid");
    if (fs.existsSync(pidFile)) throw new Error("PostgreSQL did not shut down cleanly (postmaster.pid is still there)");
    return { exit: app.exitCode };
  });

  await stage("silent uninstall", async () => {
    // NSIS's uninstaller copies itself to a temporary folder and returns at once; wait for the folder to go.
    const run = spawnSync(UNINSTALLER, ["/S"], { stdio: "ignore", timeout: 120_000 });
    if (run.error) throw run.error;
    await waitFor("the install folder to be removed", 180_000, () => !fs.existsSync(INSTALL_DIR), 2000, { appMustRun: false })
      .catch(() => {
        const rest = fs.existsSync(INSTALL_DIR) ? fs.readdirSync(INSTALL_DIR).slice(0, 10).join(", ") : "";
        throw new Error(`the install folder is still there (${rest})`);
      });
    return { removed: INSTALL_DIR };
  });
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  report.error = error instanceof Error ? error.message : String(error);
  console.error(`FAILED: ${report.error}`);
  if (app && app.exitCode === null) app.kill();
  // A server a failed stage left running would hold its logs open, and the job could not keep them.
  const pgCtl = path.join(INSTALL_DIR, "resources", "runtime", "pg", "bin", "pg_ctl.exe");
  const pgdata = path.join(FOLDERS.database, "pgdata");
  if (fs.existsSync(pgCtl) && fs.existsSync(path.join(pgdata, "postmaster.pid"))) {
    spawnSync(pgCtl, ["stop", "-D", pgdata, "-m", "fast", "-w", "-t", "60"], { stdio: "ignore", windowsHide: true, timeout: 90_000 });
  }
}
report.total_seconds = Math.round((Date.now() - started) / 1000);
report.passed = !failed;
const text = JSON.stringify(report, null, 2);
console.log(text);
if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Windows end-to-end (${process.env.SAURI_E2E_LABEL ?? "Windows"})\n\n\`\`\`json\n${text}\n\`\`\`\n`);
}
process.exit(failed ? 1 : 0);
