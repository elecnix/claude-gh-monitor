import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `gh monitor` is two processes: gh, and the extension it starts and waits
// for. gh dies on SIGTERM without passing it on. These stand-ins do the same.
// The extension ends when the session's process is gone, as the real one's
// orphan guard does, and only a stop may end it sooner.
async function fakeGh(options: { ignoresTerm?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "claude-gh-monitor-stop-"));
  const extension = join(dir, "extension");
  const gh = join(dir, "gh");
  await writeFile(
    extension,
    `#!/bin/sh
${options.ignoresTerm ? "trap '' TERM" : ""}
echo $$ > '${dir}/extension.pid'
i=0
while kill -0 "$1" 2>/dev/null; do
  i=$((i+1))
  printf '{"type":"new-general-comments","message":"comment %s"}\\n' "$i"
  sleep 0.05
done
`,
  );
  await writeFile(
    gh,
    `#!/bin/sh
echo $$ > '${dir}/gh.pid'
'${extension}' "$PPID" &
wait
`,
  );
  await chmod(extension, 0o755);
  await chmod(gh, 0o755);
  const pids = async () =>
    Promise.all(
      ["gh.pid", "extension.pid"].map(async (name) =>
        Number(await readFile(join(dir, name), "utf8")),
      ),
    );
  return { gh, pids };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(what: string, condition: () => boolean, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(10);
  }
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function startServer(gh: string) {
  const server: ChildProcessWithoutNullStreams = spawn("bun", ["run", "src/server.ts"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, GH_MONITOR_BIN: gh, GH_MONITOR_ASSUME_CHANNEL: "1" },
  });
  const lines: Array<{ id?: number; method?: string; result?: any }> = [];
  let buffer = "";
  server.stdout.setEncoding("utf8");
  server.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    const parts = buffer.split("\n");
    buffer = parts.pop() ?? "";
    lines.push(...parts.filter(Boolean).map((line) => JSON.parse(line)));
  });
  let id = 0;
  const events = () => lines.filter((line) => line.method === "notifications/claude/channel").length;
  const call = async (args: Record<string, unknown>) => {
    const mine = ++id;
    server.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: mine, method: "tools/call", params: { name: "gh_monitor", arguments: args } })}\n`,
    );
    await until(`reply ${mine}`, () => lines.some((line) => line.id === mine));
    return lines.find((line) => line.id === mine)!.result.content[0].text as string;
  };
  await call({ action: "start", url: "o/r#1" });
  await until("events flow", () => events() > 2);
  cleanups.push(() => server.kill("SIGKILL"));
  return { server, call, events };
}

describe("ending a watch", () => {
  test("stop ends gh and the extension, and nothing arrives after it", async () => {
    const fake = await fakeGh();
    const { call, events } = await startServer(fake.gh);
    const pids = await fake.pids();
    cleanups.push(() => pids.filter(alive).forEach((pid) => process.kill(pid, "SIGKILL")));

    expect(await call({ action: "stop", url: "o/r#1" })).toContain("Stopped monitoring");
    const seen = events();
    expect(pids.filter(alive)).toEqual([]);
    await Bun.sleep(300);
    expect(events()).toBe(seen);
    expect(await call({ action: "status" })).toBe("No gh monitors are running.");
  });

  test("stop ends an extension that ignores SIGTERM", async () => {
    const fake = await fakeGh({ ignoresTerm: true });
    const { call, events } = await startServer(fake.gh);
    const pids = await fake.pids();
    cleanups.push(() => pids.filter(alive).forEach((pid) => process.kill(pid, "SIGKILL")));

    await call({ action: "stop" });
    const seen = events();
    expect(pids.filter(alive)).toEqual([]);
    await Bun.sleep(200);
    expect(events()).toBe(seen);
  });

  test("stop leaves other processes of the session alone", async () => {
    const other = spawn("sleep", ["30"], { stdio: "ignore" });
    cleanups.push(() => other.kill("SIGKILL"));
    const fake = await fakeGh();
    const { call, server } = await startServer(fake.gh);
    await call({ action: "stop" });
    expect(alive(other.pid!)).toBe(true);
    expect(alive(server.pid!)).toBe(true);
  });

  for (const [name, end] of [
    ["its input closes", (s) => s.stdin.end()],
    ["it gets SIGTERM", (s) => s.kill("SIGTERM")],
    ["it gets SIGINT", (s) => s.kill("SIGINT")],
    ["it is killed with SIGKILL", (s) => s.kill("SIGKILL")],
  ] as Array<[string, (server: ChildProcessWithoutNullStreams) => void]>) {
    test(`no watch outlives the server when ${name}`, async () => {
      // An extension that also ignores SIGTERM proves the server waits for it.
      const fake = await fakeGh({ ignoresTerm: name !== "it is killed with SIGKILL" });
      const { server } = await startServer(fake.gh);
      const pids = await fake.pids();
      cleanups.push(() => pids.filter(alive).forEach((pid) => process.kill(pid, "SIGKILL")));
      end(server);
      await until("the server exits", () => server.exitCode !== null || server.signalCode !== null);
      await until("the watch is gone", () => pids.filter(alive).length === 0, 3000);
    });
  }
});
