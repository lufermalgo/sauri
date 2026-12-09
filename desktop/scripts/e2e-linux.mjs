// End-to-end run of an installed Linux package on a clean machine (Requirement 17.4), CPU only, no person in front:
// first-run setup through the setup window's own API (Chrome DevTools Protocol), local models through the app's API,
// the synthetic two-voice recording through upload -> transcription -> speakers -> summary, then a clean quit.
// Prints a JSON report (stages and timings) and appends it to $GITHUB_STEP_SUMMARY; exits 1 at the first failure.
//
// Environment:
//   SAURI_E2E_APP              the installed executable (default /opt/Sauri/sauri) or the AppImage file
//   SAURI_E2E_RUNTIME          the app's runtime folder for the engine evidence (default: resources/runtime beside
//                              SAURI_E2E_APP; for an AppImage, a folder it was extracted to)
//   SAURI_E2E_APPIMAGE_MOUNT   1: the AppImage must run from a FUSE mount (a desktop), not extracted (a container)
//   SAURI_E2E_FIXTURE          the synthetic recording (backend/tests/diar_engine/fixtures/two-voices-es.opus)
//   SAURI_E2E_DIAR_COMPONENT   optional: a speaker component folder to place by hand (one not published yet);
//                              without it the app downloads the published one, as a person's install does
//   SAURI_E2E_HOME             an empty folder used as the app's home (SAURI_DESKTOP_HOME)
//   SAURI_E2E_SCRIPT           the dialogue's script, one turn per line: the transcript must cover it
//   SAURI_E2E_CASE             busy-port: another program holds the API port before Sauri opens; the app must say
//                              which port in its window and its log, then quit leaving nothing behind
//                              session-stop: once the services run, every Sauri process gets SIGTERM at once, the
//                              AppImage's FUSE server too, as a logout or shutdown does; the database must stop cleanly
//                              update: a loopback release feed offers SAURI_E2E_UPDATE (a newer AppImage with its
//                              .sha256); the app downloads it, replaces its own file and opens again as that version
import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { coverage } from "./e2e-coverage.mjs";

const APP = process.env.SAURI_E2E_APP ?? "/opt/Sauri/sauri";
const FIXTURE = must("SAURI_E2E_FIXTURE");
const DIAR = process.env.SAURI_E2E_DIAR_COMPONENT;
const DIAR_COMPONENT = "diar-runtime-linux-x64";
const HOME = must("SAURI_E2E_HOME");
const SCRIPT = must("SAURI_E2E_SCRIPT");
const CASE = process.env.SAURI_E2E_CASE ?? "pipeline";
const RUNTIME = process.env.SAURI_E2E_RUNTIME ?? path.join(path.dirname(APP), "resources", "runtime");
// whisper-small reaches 0.96 on this dialogue (numbers come out as digits); a lost turn, start or end falls far below.
const MIN_COVERAGE = 0.85;
const MIN_TURN_COVERAGE = 0.6;
const API_PORT = 41750;
const API = `http://127.0.0.1:${API_PORT}`;
const DEVTOOLS_PORT = 9333;
// The small summary model (Requirement 17.4); transcription uses what the app recommends for this CPU-only machine.
const SUMMARY_MODEL = "qwen3.5-4b-q4_k_m";
const VAD_MODEL = "silero-vad-v6.2.0";
const EXPECTED_SPEAKERS = 2;

const report = { stages: {}, started: new Date().toISOString() };
let scriptTurns = [];
const started = Date.now();
let app;

function must(name) {
  const value = process.env[name];
  if (!value) throw new Error(`set ${name}`);
  return value;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function stage(name, run) {
  const t0 = Date.now();
  console.log(`--- ${name}`);
  const detail = await run();
  report.stages[name] = { seconds: Math.round((Date.now() - t0) / 100) / 10, ...(detail ?? {}) };
  console.log(`    ok (${report.stages[name].seconds} s)${detail ? ` ${JSON.stringify(detail)}` : ""}`);
}

async function waitFor(what, timeoutMs, probe, everyMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let value;
    try {
      value = await probe();
    } catch (error) {
      if (error?.fatal) throw error; // a final failure, not "not ready yet"
      value = undefined;
    }
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    if (app?.exitCode !== null && app?.exitCode !== undefined) throw new Error(`the app exited (${app.exitCode})`);
    await sleep(everyMs);
  }
}

// --- the setup window, through the DevTools protocol ---------------------------------------------------------------

async function evaluateInSetup(expression) {
  return evaluateIn((target) => target.url.startsWith("file:") && target.url.includes("setup"), expression);
}

/** The portal window: the page the app loads from its own API (as localhost, its window's origin). */
async function evaluateInPortal(expression) {
  return evaluateIn((target) => new RegExp(`^http://(localhost|127\\.0\\.0\\.1):${API_PORT}/`).test(target.url), expression);
}

async function evaluateIn(match, expression) {
  const targets = await (await fetch(`http://127.0.0.1:${DEVTOOLS_PORT}/json/list`)).json();
  const setup = targets.find((target) => target.type === "page" && match(target));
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
  const job = await api("POST", `/api/v1/engines/local/models/${encodeURIComponent(id)}/install`);
  const done = await waitFor(`install of ${id}`, 40 * 60_000, async () => {
    const state = await api("GET", `/api/v1/engines/local/jobs/${encodeURIComponent(job.id)}`);
    return state.state === "running" || state.state === "queued" ? undefined : state;
  }, 5000);
  if (done.state !== "done") throw new Error(`install of ${id} ended ${done.state} (${done.error ?? ""})`);
  return { bytes: done.bytes_done };
}

async function main() {
  const log = fs.openSync(path.join(HOME, "app.log"), "a");
  scriptTurns = fs.readFileSync(SCRIPT, "utf8").split("\n").map((line) => line.trim()).filter(Boolean);
  if (CASE === "update") await serveUpdate();
  if (CASE === "busy-port") {
    const holder = net.createServer();
    await new Promise((resolve, reject) => holder.once("error", reject).listen(API_PORT, "127.0.0.1", resolve));
    holder.unref();
  }

  await stage("start the installed app", async () => {
    // No --no-sandbox: Ubuntu 24.04 must run Chrome's sandbox through the package's AppArmor profile (Req. 11.6).
    app = spawn(APP, [`--remote-debugging-port=${DEVTOOLS_PORT}`], {
      env: { ...process.env, SAURI_DESKTOP_HOME: HOME },
      stdio: ["ignore", log, log],
    });
    await waitFor("the setup window", 120_000, () => evaluateInSetup("typeof sauriSetup === 'object'"));
    // Chrome's sandbox stays on in every package: no Sauri process may carry --no-sandbox.
    const unsandboxed = sauriCommandLines().filter((line) => line.includes("--no-sandbox"));
    if (unsandboxed.length) throw new Error(`Sauri runs without Chrome's sandbox:\n${unsandboxed.join("\n")}`);
    const mounted = fs.readFileSync("/proc/mounts", "utf8").includes("/.mount_Sauri");
    if (process.env.SAURI_E2E_APPIMAGE_MOUNT === "1" && !mounted) throw new Error("the AppImage did not run from its FUSE mount");
    return { processes: sauriCommandLines().length, appimage_mounted: mounted };
  });

  await stage("first screen: the computer check", async () => {
    // The setup window's first screen asks main for the hardware report; it must render on Linux with no blocker:
    // the Continue button, and no failure notice.
    const screen = await waitFor("the computer check screen", 60_000, () => evaluateInSetup(`(() => {
      const app = document.getElementById("app");
      const fail = [...app.querySelectorAll(".notice.fail")].map((node) => node.textContent);
      return document.getElementById("hardware-continue") || fail.length ? { continue: !!document.getElementById("hardware-continue"), fail } : null;
    })()`));
    if (!screen.continue || screen.fail.length) throw new Error(`the computer check screen is blocked: ${JSON.stringify(screen.fail)}`);
    const result = await evaluateInSetup(`sauriSetup.hardware().then(
      (report) => ({ ok: true, report }), (error) => ({ ok: false, error: String(error) }))`);
    if (!result?.ok) throw new Error(`the computer check failed: ${result?.error ?? "no answer"}`);
    const { report } = result;
    report.problems ??= [];
    if (report.problems.length) throw new Error(`the computer check reports a blocker: ${JSON.stringify(report.problems)}`);
    return { arch: report.arch, memory_gib: report.memoryGib, warnings: report.warnings ?? [] };
  });

  await stage("first-run setup", async () => {
    const folders = { recordings: `${HOME}/Sauri/Recordings`, database: `${HOME}/Sauri/Database`, models: `${HOME}/Sauri/Models` };
    const result = await evaluateInSetup(`(async () => {
      const named = await sauriSetup.saveName("CI");
      if (!named.ok) return { ok: false, step: "name" };
      return await sauriSetup.finish(${JSON.stringify(folders)});
    })()`);
    if (!result?.ok) throw new Error(`setup did not finish: ${JSON.stringify(result)}`);
    if (CASE === "busy-port") return;
    const tokenFile = path.join(HOME, ".config", "sauri", "secrets", "local_token");
    token = await waitFor("the local token", 60_000, () => fs.readFileSync(tokenFile, "utf8").trim() || undefined);
    await waitFor("the API", 120_000, async () => (await fetch(`${API}/health`)).ok);
  });

  if (CASE === "busy-port") {
    await stage("the app names the busy port", async () => {
      const shown = await waitFor("the error screen", 120_000, () => evaluateInSetup(
        `document.body.innerText.includes("${API_PORT}") ? document.body.innerText.trim() : null`));
      const logs = path.join(HOME, ".local", "state", "sauri", "logs");
      const logged = await waitFor("the log line", 30_000, () => fs.readdirSync(logs, { recursive: true })
        .map((name) => path.join(logs, String(name)))
        .filter((file) => fs.statSync(file).isFile())
        .some((file) => new RegExp(`startup stopped: .*${API_PORT}`).test(fs.readFileSync(file, "utf8"))));
      return { screen: shown.slice(0, 160), logged };
    });
    await cleanQuit();
    return;
  }

  if (CASE === "update") {
    await stage("update itself from the release feed", async () => {
      const next = update.version;
      const previous = path.join(path.dirname(APP), `.${path.basename(APP)}-previous`);
      await waitFor("the portal", 120_000, () => evaluateInPortal("typeof window.sauriDesktop?.updates === 'object'"));
      const ready = await waitFor(`the download of ${next}`, 20 * 60_000, () => evaluateInPortal(`(async () => {
        const updates = window.sauriDesktop.updates;
        let status = await updates.status();
        if (status.state === "idle" || status.state === "up_to_date" || status.state === "error") status = await updates.check();
        return status.state === "ready" ? status : status.state === "error" ? { failed: status.error } : null;
      })()`), 5000);
      if (ready.failed) throw Object.assign(new Error(`the update could not be downloaded: ${ready.failed}`), { fatal: true });
      if (ready.version !== next) throw new Error(`the app offers ${ready.version}, not ${next}`);
      // The apply call does not answer: the app stops, migrates, swaps its file and opens again.
      evaluateInPortal("window.sauriDesktop.updates.apply()").catch(() => undefined);
      await until("the old version to exit", 300_000, () => app.exitCode !== null || app.signalCode !== null);
      await until(`the API to answer as ${next}`, 300_000, async () => (await (await fetch(`${API}/health`)).json()).version === next);
      await until("the previous AppImage to be removed once the new one started", 120_000, () => !fs.existsSync(previous));
      const swapped = crypto.createHash("sha256").update(fs.readFileSync(APP)).digest("hex");
      if (swapped !== update.sha256) throw new Error("the AppImage file is not the downloaded one");
      return { version: next, file: path.basename(APP) };
    });
    await stage("clean quit of the new version", async () => {
      // The relaunched app is not this script's child: the quit goes to its main process, as a logout's would.
      const main = sauriProcesses().find(({ line }) => line.split(" ")[0].endsWith("/sauri") && !line.includes("--type="));
      if (!main) throw new Error("the new version's main process was not found");
      process.kill(main.pid, "SIGTERM");
      await until("every Sauri process to exit", 120_000, () => !sauriProcesses().length);
      if (fs.existsSync(`${HOME}/Sauri/Database/pgdata/postmaster.pid`)) {
        throw new Error("PostgreSQL did not shut down cleanly (postmaster.pid is still there)");
      }
    });
    return;
  }

  if (CASE === "session-stop") {
    await stage("a session stop signals every process at once", async () => {
      const signalled = sauriProcesses();
      for (const { pid } of signalled) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // already gone
        }
      }
      const deadline = Date.now() + 120_000;
      while (signalled.some(({ pid }) => fs.existsSync(`/proc/${pid}`)) && Date.now() < deadline) await sleep(1000);
      const left = sauriProcesses().map(({ line }) => line);
      if (left.length) throw new Error(`processes left behind:\n${left.join("\n")}`);
      if (fs.existsSync(`${HOME}/Sauri/Database/pgdata/postmaster.pid`)) {
        throw new Error("PostgreSQL did not shut down cleanly (postmaster.pid is still there)");
      }
      if (fs.readFileSync("/proc/mounts", "utf8").includes("/.mount_Sauri")) throw new Error("the AppImage is still mounted");
      // The FUSE server is a fork of the AppImage's runtime that never execs: its command line is the AppImage file.
      const appImage = fs.realpathSync(APP);
      return { signalled: signalled.length, fuse_server: signalled.some(({ line }) => line.split(" ")[0] === appImage) };
    });
    return;
  }

  if (DIAR) {
    await stage("place an unpublished speaker component", async () => {
      const target = path.join(HOME, ".local", "share", "sauri", "components", "diar");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      execFileSync("cp", ["-a", DIAR, target]);
    });
  }

  await stage("install the local models", async () => {
    // The welcome page installs what it recommends on its own; wait for that job before asking for more.
    await waitFor("the welcome page's install", 40 * 60_000, async () => !(await api("GET", "/api/v1/engines/local/models")).active_job, 5000);
    const listing = await api("GET", "/api/v1/engines/local/models");
    const transcription = listing.models.find((model) => model.process === "transcription" && model.recommended && model.kind === "model");
    if (!transcription) throw new Error("the app recommends no transcription model for this machine");
    const sizes = {};
    // The speaker component comes from its GitHub release, checked against the catalog like any download.
    const ids = DIAR ? [transcription.id, VAD_MODEL, SUMMARY_MODEL] : [transcription.id, VAD_MODEL, SUMMARY_MODEL, DIAR_COMPONENT];
    for (const id of ids) sizes[id] = await installModel(id);
    await api("PUT", "/api/v1/engines/processes/summary", { provider_id: null, model: `local:${SUMMARY_MODEL}`, local_fallback: true });
    return { recommended_transcription: transcription.id, installs: sizes };
  });

  await stage("engines running", async () => {
    let last = {};
    const engines = await waitFor("asr, diar and llm", 10 * 60_000, async () => {
      const status = await api("GET", "/api/v1/engines/status");
      last = Object.fromEntries(status.engines.map((engine) => [engine.id, engine.state]));
      return ["asr", "diar", "llm"].every((id) => last[id] === "running") ? last : undefined;
    }, 5000).catch((error) => {
      throw new Error(`${error.message}; last states ${JSON.stringify(last)} (see desktop.log for why)`);
    });
    return { engines };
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
    // Speakers may finish after the transcript: wait for a final diarization state (404 until it exists).
    const diarization = await waitFor("the speakers", 15 * 60_000, async () => {
      const value = await api("GET", `/api/v1/meetings/${meetingId}/diarization`);
      if (["failed", "not_reconstructible"].includes(value.diarization_state)) {
        throw Object.assign(new Error(`speaker recognition ended ${value.diarization_state}`), { fatal: true });
      }
      return value.diarization_state === "completed" ? value : undefined;
    }, 5000);
    if (diarization.speaker_count !== EXPECTED_SPEAKERS) {
      throw new Error(`expected ${EXPECTED_SPEAKERS} speakers, got ${diarization.speaker_count}`);
    }
    // Read after the speakers: the response gains its word-level turns only then.
    const transcript = await api("GET", `/api/v1/meetings/${meetingId}/transcript`);
    const text = transcript.segments.map((segment) => segment.text).join(" ");
    const covered = coverage(scriptTurns, text);
    report.transcript = {
      presentation: transcript.presentation,
      segments: transcript.segments.map(({ start_ms, end_ms, text: words }) => ({ start_ms, end_ms, text: words })),
    };
    report.coverage = covered;
    const weakTurns = covered.perTurn.map((value, index) => [index + 1, value]).filter(([, value]) => value < MIN_TURN_COVERAGE);
    if (covered.overall < MIN_COVERAGE || weakTurns.length) {
      throw new Error(`the transcript covers ${covered.overall} of the script (minimum ${MIN_COVERAGE}); weak turns: ${JSON.stringify(weakTurns)}`);
    }
    return { process_state: meeting.process_state, speakers: diarization.speaker_count, coverage: covered.overall,
             per_turn: covered.perTurn, presentation: transcript.presentation, segments: transcript.segments.length };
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

  await cleanQuit();

  await stage("engine evidence (the runtime's own tools on the same audio)", async () => {
    // What the app's transcription used underneath: the CPU backend ggml picked and the VAD segments it cut on.
    const wav = path.join(HOME, "dialogue.wav");
    execFileSync(path.join(RUNTIME, "bin", "ffmpeg"), ["-v", "error", "-y", "-i", FIXTURE, "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav]);
    const models = path.join(HOME, "Sauri", "Models");
    const vad = spawnText(path.join(RUNTIME, "bin", "whisper-vad-speech-segments"),
      ["-f", wav, "-vm", path.join(models, "ggml-silero-v6.2.0.bin"), "-vt", "0.5"]);
    const whisper = spawnText(path.join(RUNTIME, "bin", "whisper-cli"),
      ["-m", path.join(models, "ggml-small-q5_1.bin"), "-f", wav, "-l", "es", "-t", "4", "-bs", "5", "-bo", "5", "-fa", "-nt"]);
    const backend = whisper.stderr.split("\n").filter((line) => /load_backend|system_info|CPU :|AVX/.test(line));
    const segments = vad.stdout.split("\n").filter((line) => /segment/i.test(line));
    report.engine = { cpu: backend, vad_segments: segments, raw_whisper_coverage: coverage(scriptTurns, whisper.stdout) };
    return { cpu: backend.slice(0, 3), vad_segments: segments.length, raw_whisper_coverage: report.engine.raw_whisper_coverage.overall };
  });
}

async function cleanQuit() {
  await stage("clean quit", async () => {
    // The process that was started: for an extracted AppImage, the runtime, which must still stop Sauri cleanly.
    app.kill("SIGTERM");
    await waitFor("the app to exit", 120_000, () => app.exitCode !== null || app.signalCode !== null, 1000);
    // An extracted AppImage's runtime exits first; Sauri then stops its services, which must all be gone in time.
    const remaining = () => execFileSync("sh", ["-c", "pgrep -af '[r]esources/runtime/' || true"]).toString().trim();
    const deadline = Date.now() + 120_000;
    while (remaining() && Date.now() < deadline) await sleep(1000);
    const left = remaining();
    if (left) throw new Error(`processes left behind:\n${left}`);
    // PostgreSQL removes its pid file only after a clean shutdown.
    const pidFile = `${HOME}/Sauri/Database/pgdata/postmaster.pid`;
    if (fs.existsSync(pidFile)) throw new Error("PostgreSQL did not shut down cleanly (postmaster.pid is still there)");
    return { exit: app.exitCode ?? app.signalCode };
  });
}

/** A test release feed on loopback offering SAURI_E2E_UPDATE, as GitHub's Releases API and downloads would. */
const update = { version: "", sha256: "" };
async function serveUpdate() {
  const file = must("SAURI_E2E_UPDATE");
  const name = path.basename(file);
  update.version = /^Sauri-(.+)-linux-x86_64\.AppImage$/.exec(name)?.[1] ?? "";
  update.sha256 = fs.readFileSync(`${file}.sha256`, "utf8").split(/\s+/)[0];
  const server = http.createServer((request, response) => {
    const url = request.url ?? "";
    if (url === "/feed.json") {
      const asset = (asset, size) => ({ name: asset, size, browser_download_url: `${base}/lufermalgo/sauri/releases/download/v${update.version}/${asset}` });
      const body = JSON.stringify([{ tag_name: `v${update.version}`, draft: false, prerelease: false, assets: [
        asset(name, fs.statSync(file).size), asset(`${name}.sha256`, fs.statSync(`${file}.sha256`).size)] }]);
      return void response.writeHead(200, { "Content-Type": "application/json" }).end(body);
    }
    const wanted = url.endsWith(".sha256") ? `${file}.sha256` : url.endsWith(name) ? file : null;
    if (!wanted) return void response.writeHead(404).end();
    response.writeHead(200, { "Content-Length": fs.statSync(wanted).size });
    fs.createReadStream(wanted).pipe(response);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  const base = `http://127.0.0.1:${server.address().port}`;
  Object.assign(process.env, { SAURI_ALLOW_LOOPBACK_DOWNLOADS: "1", SAURI_UPDATE_FEED_URL: `${base}/feed.json` });
}

/** Waits for a state without tying it to the first process (which an update or a stop ends on purpose). */
async function until(what, timeoutMs, probe) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if (await probe()) return;
    } catch {
      // not yet
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(1000);
  }
}

/** The running Sauri processes (the app, Chrome's helpers, the services, the AppImage's FUSE server), from /proc. */
function sauriProcesses() {
  const found = [];
  for (const pid of fs.readdirSync("/proc").filter((entry) => /^\d+$/.test(entry))) {
    let line;
    try {
      line = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim();
    } catch {
      continue;
    }
    if (/sauri/i.test(line) && !line.includes("e2e-linux.mjs")) found.push({ pid: Number(pid), line });
  }
  return found;
}

function sauriCommandLines() {
  return sauriProcesses().map(({ line }) => line);
}

function spawnText(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  report.error = error instanceof Error ? error.message : String(error);
  console.error(`FAILED: ${report.error}`);
  app?.kill("SIGKILL");
}
report.total_seconds = Math.round((Date.now() - started) / 1000);
report.passed = !failed;
fs.writeFileSync(path.join(HOME, "e2e-report.json"), JSON.stringify(report, null, 2));
const text = JSON.stringify({ ...report, transcript: undefined, engine: report.engine && { ...report.engine, vad_segments: report.engine.vad_segments.length } }, null, 2);
console.log(text);
if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Linux end-to-end (${process.env.SAURI_E2E_LABEL ?? "Ubuntu"})\n\n\`\`\`json\n${text}\n\`\`\`\n`);
}
process.exit(failed ? 1 : 0);
