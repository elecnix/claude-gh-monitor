import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface } from "node:readline";

// The server reads the command line of the Claude process that launched it. In
// this test the parent is the test runner, which names no channel, so the tool
// must refuse to start a watch that could never deliver an event.
let child: ChildProcessWithoutNullStreams;
let lines: Interface;
const pending = new Map<number, (value: Record<string, unknown>) => void>();

beforeAll(() => {
  child = spawn("bun", ["run", "src/server.ts"], {
    cwd: process.cwd(),
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, GH_MONITOR_ASSUME_CHANNEL: undefined },
  });
  lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    const message = JSON.parse(line) as { id?: number };
    if (typeof message.id === "number") {
      pending.get(message.id)?.(message as Record<string, unknown>);
      pending.delete(message.id);
    }
  });
});

afterAll(() => {
  lines.close();
  child.kill("SIGTERM");
});

function request(id: number, method: string, params?: unknown) {
  const response = new Promise<Record<string, unknown>>((resolve) => {
    pending.set(id, resolve);
  });
  child.stdin.write(
    `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
  );
  return response;
}

describe("channel presence", () => {
  test("a session without the channel flag is refused, not silently deaf", async () => {
    await request(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    });
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );
    const started = await request(2, "tools/call", {
      name: "gh_monitor",
      arguments: { action: "start", url: "owner/repo#7" },
    });
    expect(started.result).toMatchObject({
      isError: true,
      content: [
        {
          type: "text",
          text: expect.stringContaining("Events will not reach this session"),
        },
      ],
    });
  });
});
