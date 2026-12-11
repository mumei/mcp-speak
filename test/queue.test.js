import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import net from "node:net";
import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createQueueSpeech } from "../src/queue-client.js";
import { prepareConfig } from "../src/queue-config.js";
import { startWeb } from "../src/web-server.js";

async function waitFor(check, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("test condition timed out");
}

async function context(t, playbackMs = 120000, idleMs = 5000, persistentSettings = false) {
  const root = await fs.mkdtemp("/tmp/mcp-speak-queue-test-");
  const listener = net.createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  const config = { directory: `${root}/queue`, port };
  if (persistentSettings) config.settingsDirectory = `${root}/settings`;
  const eventsPath = `${root}/events`;
  const env = { ...process.env, MCP_SPEAK_WEB_AUTOSTART: "0", MCP_SPEAK_QUEUE_DIR: config.directory, MCP_SPEAK_QUEUE_PORT: String(port), QUEUE_TEST_EVENTS: eventsPath, QUEUE_TEST_TIMEOUT: String(playbackMs), QUEUE_TEST_IDLE: String(idleMs) };
  if (persistentSettings) env.MCP_SPEAK_SETTINGS_DIR = config.settingsDirectory;
  const workers = [];
  const clients = [];
  const queues = [];
  async function start() {
    const worker = fork(fileURLToPath(new URL("./fixtures/worker.js", import.meta.url)), [], { env, stdio: ["ignore", "ignore", "pipe", "ipc"] });
    workers.push(worker);
    let errors = "";
    worker.stderr.on("data", (data) => { errors += data; });
    await Promise.race([
      once(worker, "message"),
      once(worker, "exit").then(() => { throw new Error(errors || "worker exited during startup"); }),
    ]);
    return worker;
  }
  const worker = await start();
  t.after(async () => {
    for (const client of clients) await client.close();
    for (const queue of queues) queue.stop();
    for (const child of workers) {
      if (child.exitCode === null && child.signalCode === null) {
        const exit = once(child, "exit");
        if (child.connected) child.send({ close: true });
        else child.kill("SIGTERM");
        await exit;
      }
    }
    await fs.rm(root, { recursive: true, force: true });
  });
  return {
    config, worker, start, root,
    queue() { const speech = createQueueSpeech({ config, autostart: false, log: () => {} }); queues.push(speech); return speech; },
    async mcp() {
      const client = new Client({ name: "integration", version: "1.0.0" }, { capabilities: {} });
      clients.push(client);
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../index.js", import.meta.url))], env, stderr: "pipe" }));
      return client;
    },
    async events() {
      return fs.readFile(eventsPath, "utf8").then((value) => value.trim().split("\n").filter(Boolean).map(JSON.parse), (error) => { if (error.code === "ENOENT") return []; throw error; });
    },
  };
}

test("two real MCP processes share FIFO and never overlap playback", async (t) => {
  const c = await context(t);
  const [one, two] = await Promise.all([c.mcp(), c.mcp()]);
  for (const [client, text] of [[one, "one"], [two, "two"]]) {
    const result = await client.callTool({ name: "speak", arguments: { text } });
    assert.notEqual(result.isError, true);
  }
  const events = await waitFor(async () => { const events = await c.events(); return events.length === 4 && events; });
  assert.deepEqual(events.map(({ type, text }) => [type, text]), [["start", "one"], ["end", "one"], ["start", "two"], ["end", "two"]]);
  assert.ok(events[2].time >= events[1].time);
});

test("shared settings resolve omitted fields once, keep queued jobs unchanged and survive restart", async (t) => {
  const c = await context(t); const one = c.queue(); const two = c.queue();
  assert.deepEqual(await one.settings(), { voice: null, rate: 175 });
  await one.mute("hold");
  const before = await one.speak({ text: "before saving" });
  await two.saveSettings({ voice: "Kyoko", rate: 220 });
  assert.equal((await fs.stat(`${c.config.directory}/speech-settings.json`)).mode & 0o777, 0o600);
  const after = await one.speak({ text: "after saving" });
  assert.equal(before.rate, 175); assert.equal(before.voice, undefined);
  assert.equal(after.rate, 220); assert.equal(after.voice, "Kyoko");
  const explicitVoice = await one.speak({ text: "voice override", voice: "Samantha" });
  const explicitRate = await one.speak({ text: "rate override", rate: 140 });
  assert.equal(explicitVoice.voice, "Samantha"); assert.equal(explicitVoice.rate, 220);
  assert.equal(explicitRate.voice, "Kyoko"); assert.equal(explicitRate.rate, 140);
  await two.saveSettings({ voice: null, rate: 175 });
  const entries = (await one.history()).entries;
  assert.equal(entries.find((entry) => entry.jobId === before.jobId).rate, 175);
  assert.equal(entries.find((entry) => entry.jobId === after.jobId).rate, 220);
  await two.saveSettings({ voice: "Kyoko", rate: 225 });
  const mcp = await c.mcp();
  const accepted = await mcp.callTool({ name: "speak", arguments: { text: "real MCP shared defaults" } });
  assert.match(accepted.content[0].text, /音声: Kyoko/); assert.match(accepted.content[0].text, /速度: 225/);
  await assert.rejects(one.saveSettings({ voice: null, rate: 501 }), /1〜500/);
  const exited = once(c.worker, "exit"); c.worker.send({ close: true }); await exited; await c.start();
  assert.deepEqual(await two.settings(), { voice: "Kyoko", rate: 225 });
  assert.equal((await two.status()).muted, true);
});

test("Web saves persist beyond queue removal and restart with multiple MCP clients", async t => {
  const c = await context(t, 120000, 5000, true);
  const one = c.queue(); const two = c.queue();
  const clients = await Promise.all([c.mcp(), c.mcp()]);
  const web = await startWeb({ port: 0, speech: { ...c.queue(), listVoices: async () => "Kyoko ja_JP # hello\nOtoya ja_JP # hello" } });
  t.after(() => web.close());
  const post = args => fetch(`${web.origin}/api/settings`, { method: "POST", headers: { Origin: web.origin, "Content-Type": "application/json" }, body: JSON.stringify(args) });
  const saved = await post({ voice: "Kyoko", rate: 240 });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { voice: "Kyoko", rate: 240 });
  const read = async () => (await (await fetch(`${web.origin}/api/state`)).json()).state.settings;
  assert.deepEqual(await read(), { voice: "Kyoko", rate: 240 });
  const results = await Promise.all([one.saveSettings({ voice: "Otoya", rate: 250 }), two.saveSettings({ voice: "Kyoko", rate: 260 })]);
  const latest = await one.settings();
  assert.ok(results.some(value => JSON.stringify(value) === JSON.stringify(latest)));
  assert.deepEqual(JSON.parse(await fs.readFile(`${c.config.settingsDirectory}/speech-settings.json`, "utf8")), latest);
  const exited = once(c.worker, "exit"); c.worker.send({ close: true }); await exited;
  await fs.rm(c.config.directory, { recursive: true });
  await c.start();
  assert.deepEqual(await read(), latest);
  await one.mute("hold");
  for (const client of clients) {
    const response = await client.callTool({ name: "speak", arguments: { text: "restored saved settings" } });
    assert.match(response.content[0].text, new RegExp(`音声: ${latest.voice}`));
    assert.match(response.content[0].text, new RegExp(`速度: ${latest.rate}`));
  }
  const file = `${c.config.settingsDirectory}/speech-settings.json`;
  await fs.rename(file, `${file}.backup`); await fs.mkdir(file);
  const failed = await post({ voice: "Kyoko", rate: 300 });
  assert.equal(failed.status, 503); assert.match((await failed.json()).error, /音声設定ファイル/);
  assert.deepEqual(await read(), latest);
  await fs.rmdir(file); await fs.rename(`${file}.backup`, file);
});

test("preview obeys both mute modes and shares FIFO without applying draft settings", async (t) => {
  const c = await context(t); const one = c.queue(); const two = c.queue();
  await one.saveSettings({ voice: "Kyoko", rate: 230 });
  await one.mute("hold");
  await two.speak({ text: "normal before preview" });
  const preview = await one.preview({ text: "preview draft", rate: 150 });
  await two.speak({ text: "normal after preview" });
  assert.equal(preview.rate, 150); assert.equal(preview.voice, undefined);
  assert.equal((await one.status()).pending, 3); assert.equal((await one.status()).muted, true);
  assert.deepEqual(await one.settings(), { voice: "Kyoko", rate: 230 });
  assert.equal((await one.history()).entries.find((entry) => entry.jobId === preview.jobId).kind, "preview");
  await one.unmute();
  const events = await waitFor(async () => { const rows = await c.events(); return rows.length === 6 && rows; });
  assert.deepEqual(events.filter((row) => row.type === "start").map((row) => row.text), ["normal before preview", "preview draft", "normal after preview"]);
  assert.ok(events[2].time >= events[1].time); assert.ok(events[4].time >= events[3].time);
  await one.mute("discard");
  assert.equal((await one.preview({ text: "discard preview", rate: 150 })).discarded, true);
  assert.equal((await one.status()).muted, true); assert.equal((await one.status()).pending, 0);
  assert.deepEqual(await one.settings(), { voice: "Kyoko", rate: 230 });
});

test("unsafe persisted speech settings reject shared permissions and symlinks", async (t) => {
  const c = await context(t); const exited = once(c.worker, "exit"); c.worker.send({ close: true }); await exited;
  const { startWorker } = await import("../src/worker.js");
  const destination = `${c.config.directory}/speech-settings.json`;
  await fs.writeFile(destination, JSON.stringify({ voice: null, rate: 175 }), { mode: 0o644 });
  await assert.rejects(startWorker({ config: c.config }), /音声設定ファイルの権限/);
  await fs.unlink(destination);
  const target = `${c.config.directory}/other-settings`;
  await fs.writeFile(target, JSON.stringify({ voice: null, rate: 175 }), { mode: 0o600 });
  await fs.symlink(target, destination);
  await assert.rejects(startWorker({ config: c.config }), { code: "ELOOP" });
});

test("Web controls use the same worker, distinguish outcomes and clear only history", async (t) => {
  const c = await context(t);
  const one = c.queue();
  const web = await startWeb({ port: 0, speech: c.queue() });
  t.after(() => web.close());
  const headers = { Origin: web.origin, "Content-Type": "application/json" };
  const control = async (path, body = {}) => {
    const response = await fetch(`${web.origin}/api/${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal(response.status, 200); return response.json();
  };
  await control("mute", { mode: "hold" });
  await one.speak({ text: "<img src=x onerror=alert(1)>" });
  const state = await (await fetch(`${web.origin}/api/state`, { headers })).json();
  assert.equal(state.state.workerPid, c.worker.pid);
  assert.equal(state.state.pending, 1);
  assert.equal(state.history.entries[0].status, "accepted");
  await control("mute", { mode: "discard" });
  await one.speak({ text: "dropped" });
  assert.deepEqual((await one.history()).entries.map((entry) => entry.status), ["discarded", "discarded"]);
  await control("unmute");
  await one.speak({ text: "hang" });
  await waitFor(async () => (await one.status()).current?.status === "playing");
  assert.equal((await one.status()).current.text, "hang");
  await control("mute", { mode: "hold" });
  await waitFor(async () => (await one.history()).entries[0].status === "cancelled");
  await control("unmute");
  await one.speak({ text: "fail" });
  await waitFor(async () => (await one.history()).entries[0].status === "failed");
  await one.speak({ text: "done" });
  await waitFor(async () => (await one.history()).entries[0].status === "completed");
  await control("mute", { mode: "hold" });
  await one.speak({ text: "still pending" });
  await control("clear-history");
  assert.equal((await one.history()).entries.length, 0);
  assert.equal((await one.status()).pending, 1);
  assert.equal((await one.status()).muted, true);
});

test("history is bounded, truncates long text and disappears on worker restart", async (t) => {
  const c = await context(t);
  const one = c.queue();
  await one.mute("discard");
  for (let i = 0; i < 102; i++) await one.speak({ text: `${i}:${"\u0001".repeat(1024)}` });
  const history = await one.history();
  assert.equal(history.entries.length, 100);
  assert.equal(Array.from(history.entries[0].text).length, 512);
  assert.equal(history.entries[0].truncated, true);
  assert.ok(history.entries.at(-1).text.startsWith("2:"));
  const exit = once(c.worker, "exit"); c.worker.send({ close: true }); await exit;
  await c.start();
  assert.equal((await one.history()).entries.length, 0);
  assert.equal((await one.status()).muteMode, "discard");
  assert.equal((await one.status()).muted, true);
});

test("failed playback advances the common queue", async (t) => {
  const c = await context(t);
  const one = c.queue();
  const two = c.queue();
  await one.speak({ text: "fail" });
  await two.speak({ text: "next" });
  const events = await waitFor(async () => { const events = await c.events(); return events.length === 4 && events; });
  assert.deepEqual(events.map(({ type, text }) => [type, text]), [["start", "fail"], ["end", "fail"], ["start", "next"], ["end", "next"]]);
});

test("client disconnect cancels only its own active job and pending work", async (t) => {
  const c = await context(t);
  const one = c.queue();
  const two = c.queue();
  await one.speak({ text: "hang" });
  await waitFor(async () => (await c.events()).length === 1);
  await one.speak({ text: "discarded" });
  await two.speak({ text: "survivor" });
  one.stop();
  const events = await waitFor(async () => { const events = await c.events(); return events.length === 4 && events; });
  assert.deepEqual(events.map(({ type, text }) => [type, text]), [["start", "hang"], ["end", "hang"], ["start", "survivor"], ["end", "survivor"]]);
});

test("SIGKILL of worker stops owned playback before replacement worker plays", async (t) => {
  const c = await context(t);
  const one = c.queue();
  await one.speak({ text: "hang" });
  await waitFor(async () => (await c.events()).length === 1);
  const exited = once(c.worker, "exit");
  c.worker.kill("SIGKILL");
  await exited;
  await c.start();
  const two = c.queue();
  await two.speak({ text: "replacement" });
  const events = await waitFor(async () => { const events = await c.events(); return events.length === 4 && events; });
  assert.deepEqual(events.map(({ type, text }) => [type, text]), [["start", "hang"], ["end", "hang"], ["start", "replacement"], ["end", "replacement"]]);
});

test("unauthenticated IPC, unsafe directories, and oversized input are rejected", async (t) => {
  const c = await context(t);
  const bad = net.createConnection({ host: "127.0.0.1", port: c.config.port });
  await once(bad, "connect");
  bad.write(JSON.stringify({ id: "bad", type: "hello", version: 1, token: "x".repeat(64) }) + "\n");
  const [data] = await once(bad, "data");
  assert.equal(JSON.parse(data.toString()).ok, false);
  bad.destroy();
  await assert.rejects(c.queue().speak({ text: "x".repeat(65537) }), /64KiB/);
  await fs.chmod(c.config.directory, 0o755);
  await assert.rejects(prepareConfig(c.config), /700/);
  await fs.chmod(c.config.directory, 0o700);
});

test("stop discards pending speech and allows later work", async (t) => {
  const c = await context(t);
  const one = c.queue();
  await one.speak({ text: "hang" });
  await waitFor(async () => (await c.events()).length === 1);
  await one.speak({ text: "discarded" });
  assert.equal((await one.stopQueue()).discarded, 1);
  await one.speak({ text: "after stop" });
  const events = await waitFor(async () => { const events = await c.events(); return events.length === 4 && events; });
  assert.equal(events[2].text, "after stop");
});

test("hold mute stops current speech without replay and releases FIFO on unmute", async (t) => {
  const c = await context(t);
  const one = c.queue();
  const two = c.queue();
  await one.speak({ text: "hang" });
  await waitFor(async () => (await c.events()).length === 1);
  await one.speak({ text: "held one" });
  await two.mute("hold");
  await two.speak({ text: "held two" });
  await waitFor(async () => (await c.events()).length === 2);
  const status = await one.status();
  assert.equal(status.muted, true);
  assert.equal(status.muteMode, "hold");
  assert.equal(status.pending, 2);
  await two.unmute();
  const events = await waitFor(async () => { const events = await c.events(); return events.length === 6 && events; });
  assert.deepEqual(events.filter((event) => event.type === "start").map((event) => event.text), ["hang", "held one", "held two"]);
});

test("discard and switching modes drop old speech rather than replay it", async (t) => {
  const c = await context(t);
  const one = c.queue();
  await one.mute("hold");
  await one.speak({ text: "old hold" });
  assert.equal((await one.mute("discard")).discarded, 1);
  assert.equal((await one.speak({ text: "discard new" })).discarded, true);
  assert.equal((await one.status()).pending, 0);
  await one.mute("hold");
  await one.speak({ text: "new hold" });
  await one.unmute();
  const events = await waitFor(async () => { const events = await c.events(); return events.length === 2 && events; });
  assert.equal(events[0].text, "new hold");
});

test("hold capacity rejects new job and preserves the 100 existing jobs", async (t) => {
  const c = await context(t);
  const one = c.queue();
  await one.mute("hold");
  for (let number = 0; number < 100; number++) await one.speak({ text: String(number) });
  await assert.rejects(one.speak({ text: "overflow" }), /満杯/);
  assert.equal((await one.status()).pending, 100);
  assert.equal((await one.stopQueue()).discarded, 100);
  assert.deepEqual(await c.events(), []);
});

test("MCP controls report mute mode and reject invalid mode", async (t) => {
  const c = await context(t);
  const client = await c.mcp();
  const muted = await client.callTool({ name: "mute_speech", arguments: { mode: "hold" } });
  assert.notEqual(muted.isError, true);
  const status = await client.callTool({ name: "queue_status", arguments: {} });
  assert.equal(JSON.parse(status.content[0].text).muteMode, "hold");
  const invalid = await client.callTool({ name: "mute_speech", arguments: { mode: "other" } });
  assert.equal(invalid.isError, true);
  const stopped = await client.callTool({ name: "stop_speech" });
  assert.notEqual(stopped.isError, true);
  const released = await client.callTool({ name: "unmute_speech" });
  assert.equal(JSON.parse(released.content[0].text).muted, false);
});

test("abandoned playback lease fails closed instead of overlapping unknown speech", async (t) => {
  const c = await context(t);
  const lease = `${c.config.directory}/playback.json`;
  const record = JSON.stringify({ owner: "abandoned" });
  await fs.writeFile(lease, record, { mode: 0o600 });
  const one = c.queue();
  await one.speak({ text: "must not start" });
  const status = await waitFor(async () => { const state = await one.status(); return state.fault && state; });
  assert.match(status.fault, /停止を確認できません/);
  const client = await c.mcp();
  const recovery = await client.callTool({ name: "recover_queue" });
  assert.equal(recovery.isError, true);
  assert.match(recovery.content[0].text, /停止を確認できません/);
  assert.equal(await fs.readFile(lease, "utf8"), record);
  await assert.rejects(one.speak({ text: "also denied" }), /停止を確認できません/);
  assert.deepEqual(await c.events(), []);
});

test("MCP recovers only a stopped playback lease and reconnects to a fresh worker", async (t) => {
  const c = await context(t, 120000, 5000, true);
  const lease = `${c.config.directory}/playback.json`;
  const client = await c.mcp();
  const one = c.queue();
  const shortLived = async () => {
    const child = spawn(process.execPath, ["-e", ""]);
    assert.deepEqual(await once(child, "exit"), [0, null]);
    return child.pid;
  };
  const [guardPid, sayPid] = await Promise.all([shortLived(), shortLived()]);
  try {
    const healthy = await client.callTool({ name: "recover_queue" });
    assert.notEqual(healthy.isError, true, healthy.content[0].text);
    assert.deepEqual(JSON.parse(healthy.content[0].text), { recovered: false });
    assert.equal((await one.status()).workerPid, c.worker.pid);

    const settings = { voice: "Kyoko", rate: 220 };
    await one.saveSettings(settings);
    await fs.writeFile(lease, JSON.stringify({ owner: "abandoned", guardPid, sayPid }), { mode: 0o600 });
    await one.speak({ text: "must not replay" });
    await waitFor(async () => (await one.status()).fault);
    await one.mute("hold");

    for (const record of [
      { owner: "abandoned", guardPid: process.pid, sayPid },
      { owner: "abandoned", guardPid, sayPid: process.pid },
      { owner: "abandoned", guardPid },
    ]) {
      const contents = JSON.stringify(record);
      await fs.writeFile(lease, contents);
      const refused = await client.callTool({ name: "recover_queue" });
      assert.equal(refused.isError, true);
      assert.match(refused.content[0].text, /停止を確認できません/);
      assert.equal(await fs.readFile(lease, "utf8"), contents);
      assert.equal((await one.status()).workerPid, c.worker.pid);
    }

    await fs.writeFile(lease, JSON.stringify({ owner: "abandoned", guardPid, sayPid }));
    const recovery = await client.callTool({ name: "recover_queue" });
    assert.notEqual(recovery.isError, true, recovery.content[0].text);
    const result = JSON.parse(recovery.content[0].text);
    assert.equal(result.recovered, true);
    assert.notEqual(result.workerPid, c.worker.pid);
    await assert.rejects(fs.stat(lease), { code: "ENOENT" });
    const state = await one.status();
    assert.equal(state.workerPid, result.workerPid);
    assert.equal(state.fault, null);
    assert.equal(state.pending, 0);
    assert.equal(state.muted, true);
    assert.equal(state.muteMode, "hold");
    assert.deepEqual(state.settings, settings);
    assert.deepEqual(await c.events(), []);

    const accepted = await client.callTool({ name: "speak", arguments: { text: "accepted after recovery" } });
    assert.notEqual(accepted.isError, true, accepted.content[0].text);
    assert.equal((await one.status()).pending, 1);
    const refused = await client.callTool({ name: "recover_queue" });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /待機中/);
    assert.equal((await one.status()).pending, 1);
  } finally {
    await one.shutdownWorker().catch((error) => { if (error.code !== "ECONNREFUSED") throw error; });
  }
});

test("worker stays exclusive, uses owned token permissions, and permits only its IPC", async (t) => {
  const c = await context(t);
  assert.equal((await fs.stat(c.config.directory)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(`${c.config.directory}/token`)).mode & 0o777, 0o600);
  const one = c.queue();
  const status = await one.status();
  assert.equal(status.workerPid, c.worker.pid);
  const { startWorker } = await import("../src/worker.js");
  await assert.rejects(startWorker({ config: c.config }), { code: "EADDRINUSE" });
});

test("mute state survives worker restart and does not silently unmute", async (t) => {
  const c = await context(t);
  const one = c.queue();
  await one.mute("discard");
  const exit = once(c.worker, "exit");
  c.worker.send({ close: true });
  await exit;
  await c.start();
  const two = c.queue();
  assert.equal((await two.status()).muted, true);
  assert.equal((await two.status()).muteMode, "discard");
  assert.equal((await two.speak({ text: "silenced" })).discarded, true);
  assert.deepEqual(await c.events(), []);
});

test("existing MCP clients reconnect after worker restart, preserve mute and share FIFO", async (t) => {
  const c = await context(t);
  const [one, two] = await Promise.all([c.mcp(), c.mcp()]);
  await one.callTool({ name: "mute_speech", arguments: { mode: "hold" } });
  await two.callTool({ name: "queue_status" });
  const exited = once(c.worker, "exit");
  c.worker.send({ close: true });
  await exited;
  await c.start();
  const state = await one.callTool({ name: "queue_status" });
  assert.notEqual(state.isError, true);
  assert.equal(JSON.parse(state.content[0].text).muteMode, "hold");
  assert.equal(JSON.parse(state.content[0].text).muted, true);
  for (const [client, text] of [[one, "resumed one"], [two, "resumed two"]]) {
    const result = await client.callTool({ name: "speak", arguments: { text } });
    assert.notEqual(result.isError, true);
  }
  assert.deepEqual(await c.events(), []);
  await two.callTool({ name: "unmute_speech" });
  const events = await waitFor(async () => { const events = await c.events(); return events.length === 4 && events; });
  assert.deepEqual(events.map(({ type, text }) => [type, text]), [["start", "resumed one"], ["end", "resumed one"], ["start", "resumed two"], ["end", "resumed two"]]);
  assert.ok(events[2].time >= events[1].time);
});

test("two MCP processes starting simultaneously elect only one common worker", async (t) => {
  const c = await context(t);
  const exit = once(c.worker, "exit");
  c.worker.send({ close: true });
  await exit;
  const [one, two] = await Promise.all([c.mcp(), c.mcp()]);
  const states = await Promise.all([one, two].map((client) => client.callTool({ name: "queue_status" })));
  for (const state of states) assert.notEqual(state.isError, true, state.content[0]?.text);
  assert.equal(JSON.parse(states[0].content[0].text).workerPid, JSON.parse(states[1].content[0].text).workerPid);
  await c.queue().shutdownWorker();
});

test("UTF-8 byte limit survives JSON escaping and cancelled requests never enqueue", async (t) => {
  const c = await context(t);
  const one = c.queue();
  await one.mute("hold");
  await one.speak({ text: "\u0001".repeat(65536) });
  assert.equal((await one.status()).pending, 1);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(one.speak({ text: "cancelled" }, { signal: controller.signal }), /キャンセル/);
  assert.equal((await one.status()).pending, 1);
});

test("playback timeout kills an unresponsive owned player and advances FIFO", async (t) => {
  const c = await context(t, 250);
  const one = c.queue();
  await one.speak({ text: "ignore" });
  await waitFor(async () => (await c.events()).length === 1);
  await one.speak({ text: "after timeout" });
  const events = await waitFor(async () => { const events = await c.events(); return events.length === 3 && events; });
  assert.equal(events[1].text, "after timeout");
  assert.throws(() => process.kill(events[0].pid, 0), { code: "ESRCH" });
});

test("global stop leaves unrelated processes alive", async (t) => {
  const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await once(unrelated, "spawn");
  t.after(async () => {
    const exit = once(unrelated, "exit");
    unrelated.kill("SIGTERM");
    await exit;
  });
  const c = await context(t);
  const one = c.queue();
  await one.speak({ text: "hang" });
  await waitFor(async () => (await c.events()).length === 1);
  await one.stopQueue();
  await waitFor(async () => (await c.events()).length === 2);
  assert.doesNotThrow(() => process.kill(unrelated.pid, 0));
});

test("idle worker exits after its last client disconnects", async (t) => {
  const c = await context(t, 120000, 500);
  const one = c.queue();
  await one.status();
  const exited = once(c.worker, "exit");
  const started = Date.now();
  one.stop();
  await exited;
  assert.ok(Date.now() - started >= 450);
});

test("SIGKILL of playback guard faults the worker rather than overlapping orphan playback", async (t) => {
  const c = await context(t);
  const one = c.queue();
  await one.speak({ text: "hang" });
  await waitFor(async () => (await c.events()).length === 1);
  const record = JSON.parse(await fs.readFile(`${c.config.directory}/playback.json`, "utf8"));
  const playerPid = (await c.events())[0].pid;
  assert.equal(record.sayPid, playerPid);
  t.after(() => { try { process.kill(playerPid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; } });
  process.kill(record.guardPid, "SIGKILL");
  await one.speak({ text: "must not overlap" });
  await waitFor(async () => (await one.status()).fault);
  assert.equal((await c.events()).length, 1);
});
