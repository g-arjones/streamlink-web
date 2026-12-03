import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

interface RunningServer {
  baseUrl: string;
  stop: () => Promise<void>;
}

async function getFreePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      if (address === null || typeof address === "string") {
        srv.close(() => reject(new Error("Failed to acquire an ephemeral TCP port")));
        return;
      }
      const { port } = address;
      srv.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
        } else {
          resolvePort(port);
        }
      });
    });
  });
}

async function waitForServerHealth(
  baseUrl: string,
  proc: ChildProcess,
  logs: string[],
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(
        `e2e_server exited early with code ${proc.exitCode}. Logs:\n${logs.join("")}`,
      );
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) {
        return;
      }
    } catch {
      // Server is still starting up.
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for e2e_server at ${baseUrl}. Logs:\n${logs.join("")}`);
}

async function startE2eServer(port: number, dataDir: string): Promise<RunningServer> {
  const baseUrl = `http://127.0.0.1:${port}`;
  const logs: string[] = [];

  const proc = spawn(
    "uv",
    ["run", "python", "tests/e2e_server.py", "--port", String(port), "--data-dir", dataDir],
    {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  proc.stdout?.on("data", (chunk: Buffer) => {
    logs.push(chunk.toString());
  });
  proc.stderr?.on("data", (chunk: Buffer) => {
    logs.push(chunk.toString());
  });

  const stop = async (): Promise<void> => {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      return;
    }
    await new Promise<void>((resolveStop) => {
      let settled = false;
      const finish = () => {
        if (!settled) {
          settled = true;
          clearTimeout(forceTimer);
          resolveStop();
        }
      };

      proc.once("exit", finish);
      proc.kill("SIGTERM");

      const forceTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          proc.kill("SIGKILL");
        }
        finish();
      }, 5000);
    });
  };

  try {
    await waitForServerHealth(baseUrl, proc, logs);
  } catch (err) {
    await stop();
    throw err;
  }

  return { baseUrl, stop };
}

test("full lifecycle: favorite, probe, live WS sync, 2-viewer MSE fan-out, restart restore, and stop", async ({
  browser,
}) => {
  const port = await getFreePort();
  const dataDir = mkdtempSync(join(tmpdir(), "streamlink-web-e2e-"));
  let server: RunningServer | null = null;

  const desktopContext = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  });
  const webosContext = await browser.newContext({
    viewport: { width: 1536, height: 856 },
  });

  try {
    server = await startE2eServer(port, dataDir);
    const { baseUrl } = server;

    const page1 = await desktopContext.newPage();
    await page1.goto(baseUrl);
    await expect(page1.getByText("Connected", { exact: true })).toBeVisible();

    // Add favorite, probe available qualities, save, and start.
    await page1.getByRole("button", { name: "Add Favorite" }).click();
    const dialog = page1.getByRole("dialog");
    await expect(dialog).toBeVisible();

    await dialog.getByLabel(/^Stream URL/).fill("https://twitch.tv/e2echan");
    await dialog.getByRole("button", { name: "Probe" }).click();

    await expect(dialog.getByText("twitch", { exact: true })).toBeVisible();
    await expect(dialog.getByLabel("Name")).toHaveValue("e2echan");

    await dialog.getByLabel("Quality").click();
    await expect(page1.getByRole("option", { name: "1080p60" })).toBeVisible();
    await expect(page1.getByRole("option", { name: "720p60" })).toBeVisible();
    await expect(page1.getByRole("option", { name: "best" })).toBeVisible();
    await page1.getByRole("option", { name: "720p60" }).click();

    await dialog.getByRole("button", { name: "Save Favorite" }).click();
    await expect(dialog).toBeHidden();

    // Open Page 2 on LG webOS TV viewport BEFORE starting so it proves live WS push without reload.
    const page2 = await webosContext.newPage();
    await page2.goto(baseUrl);
    await expect(page2.getByText("Connected", { exact: true })).toBeVisible();
    await expect(page2.getByText("e2echan", { exact: true })).toBeVisible();
    await expect(page2.getByText("stopped", { exact: true })).toBeVisible();

    // Start on Page 1 -> Page 2 receives running card over WebSocket without reloading.
    await page1.getByRole("button", { name: "Start" }).click();
    await expect(page1.getByText("running", { exact: true })).toBeVisible();
    await expect(page2.getByText("running", { exact: true })).toBeVisible();
    await expect(page2.getByRole("button", { name: "Watch" })).toBeVisible();

    // Click Watch on both Page 1 and Page 2 simultaneously.
    await Promise.all([
      page1.getByRole("button", { name: "Watch" }).click(),
      page2.getByRole("button", { name: "Watch" }).click(),
    ]);

    const video1 = page1.locator("video");
    const video2 = page2.locator("video");
    await expect(video1).toBeVisible();
    await expect(video2).toBeVisible();

    await expect
      .poll(
        async () => {
          return await page1.evaluate(() => {
            const v = document.querySelector("video");
            return v ? v.currentTime : 0;
          });
        },
        { timeout: 15_000, message: "Page 1 video currentTime did not advance past 0.2s" },
      )
      .toBeGreaterThan(0.2);

    await expect
      .poll(
        async () => {
          return await page2.evaluate(() => {
            const v = document.querySelector("video");
            return v ? v.currentTime : 0;
          });
        },
        { timeout: 15_000, message: "Page 2 video currentTime did not advance past 0.2s" },
      )
      .toBeGreaterThan(0.2);

    // Verify 1-to-N fan-out: 2 active viewers served by 1 upstream ffmpeg process.
    await expect
      .poll(async () => {
        const res = await fetch(`${baseUrl}/api/streams`);
        const streams = (await res.json()) as Array<{ viewer_count: number }>;
        return streams[0]?.viewer_count ?? 0;
      })
      .toBe(2);

    const statsRes = await fetch(`${baseUrl}/api/e2e/stats`);
    expect(statsRes.ok).toBe(true);
    const stats = (await statsRes.json()) as { open_count: number; active_processes: number };
    expect(stats.open_count).toBe(1);
    expect(stats.active_processes).toBe(1);

    // Verify webOS top-bar safe clearance on player-controls (top > 200).
    const controlsBox = await page2.getByTestId("player-controls").boundingBox();
    expect(controlsBox).not.toBeNull();
    expect(controlsBox!.y).toBeGreaterThan(200);

    // Return both pages to Dashboard before restarting the backend.
    await page1.getByRole("button", { name: "Back" }).click();
    await page2.getByRole("button", { name: "Back" }).click();
    await expect(page1.getByRole("button", { name: "Stop" })).toBeVisible();
    await expect(page2.getByRole("button", { name: "Stop" })).toBeVisible();

    // Stop and restart e2e_server.py pointing at the same data_dir, then reload Page 2.
    await server.stop();
    server = null;
    server = await startE2eServer(port, dataDir);

    await page2.reload();
    await expect(page2.getByText("Connected", { exact: true })).toBeVisible();
    await expect(page2.getByText("e2echan", { exact: true })).toBeVisible();
    await expect(page2.getByText("running", { exact: true })).toBeVisible();

    // Wait for Page 1's WebSocket to auto-reconnect, then click Stop on Page 1.
    await expect(page1.getByText("Connected", { exact: true })).toBeVisible();
    await page1.getByRole("button", { name: "Stop" }).click();

    await expect(page1.getByText("stopped", { exact: true })).toBeVisible();
    await expect(page2.getByText("stopped", { exact: true })).toBeVisible();
    await expect(page2.getByRole("button", { name: "Start" })).toBeVisible();

    await expect
      .poll(async () => {
        const res = await fetch(`${baseUrl}/api/e2e/stats`);
        const afterStop = (await res.json()) as { active_processes: number };
        return afterStop.active_processes;
      })
      .toBe(0);
  } finally {
    await Promise.allSettled([desktopContext.close(), webosContext.close()]);
    if (server !== null) {
      await server.stop();
    }
    rmSync(dataDir, { recursive: true, force: true });
  }
});
