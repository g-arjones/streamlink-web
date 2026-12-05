import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page, type Request } from "@playwright/test";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

interface RunningServer {
  baseUrl: string;
  stop: () => Promise<void>;
}

interface E2eStats {
  open_count: number;
  active_processes: number;
  open_qualities: string[];
}

async function fetchE2eStats(baseUrl: string): Promise<E2eStats> {
  const res = await fetch(`${baseUrl}/api/e2e/stats`);
  expect(res.ok).toBe(true);
  return (await res.json()) as E2eStats;
}

async function fetchStreamViewerCount(baseUrl: string, name: string): Promise<number> {
  const res = await fetch(`${baseUrl}/api/streams`);
  expect(res.ok).toBe(true);
  const streams = (await res.json()) as Array<{ name: string; viewer_count: number }>;
  return streams.find((stream) => stream.name === name)?.viewer_count ?? -1;
}

async function waitForVideoPlayback(page: Page, label: string, minTime = 0.2): Promise<void> {
  await expect(page.locator("video")).toBeVisible();
  await expect
    .poll(
      async () => {
        return await page.evaluate(() => {
          const video = document.querySelector("video");
          return video ? video.currentTime : 0;
        });
      },
      { timeout: 15_000, message: `${label} video currentTime did not advance past ${minTime}s` },
    )
    .toBeGreaterThan(minTime);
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

test("stateless per-viewer streaming: favorite, live WS sync, per-viewer quality, quick play handoff, offline detection, and restart persistence", async ({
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
    const page2 = await webosContext.newPage();
    await Promise.all([page1.goto(baseUrl), page2.goto(baseUrl)]);
    await expect(page1.getByText("Connected", { exact: true })).toBeVisible();
    await expect(page2.getByText("Connected", { exact: true })).toBeVisible();

    // 1. Add favorite via modal (no Start checkbox) -> pushed to Page 2 via WS with Watch directly.
    await page1.getByRole("button", { name: "Add Favorite" }).click();
    const dialog = page1.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("checkbox")).toHaveCount(0);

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

    for (const page of [page1, page2]) {
      await expect(page.getByText("e2echan", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Watch" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Start" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Stop" })).toHaveCount(0);
    }

    // 2. Click Watch on both Page 1 (desktop) and Page 2 (LG webOS) -> independent per-viewer quality.
    await Promise.all([
      page1.getByRole("button", { name: "Watch" }).click(),
      page2.getByRole("button", { name: "Watch" }).click(),
    ]);

    await Promise.all([
      waitForVideoPlayback(page1, "Page 1 (720p60)"),
      waitForVideoPlayback(page2, "Page 2 (720p60)"),
    ]);

    // Verify webOS top-bar safe clearance on player-controls (top > 200).
    const controlsBox = await page2.getByTestId("player-controls").boundingBox();
    expect(controlsBox).not.toBeNull();
    expect(controlsBox!.y).toBeGreaterThan(200);

    // Switch Page 2's in-player Stream quality to 1080p60 while Page 1 remains on 720p60.
    const qualitySwitchResponsePromise = page2.waitForResponse(
      (res) => res.url().includes("/stream.ts") && res.url().includes("quality=1080p60"),
    );
    await page2.getByRole("textbox", { name: "Stream quality" }).click();
    await expect(page2.getByRole("option", { name: "1080p60" })).toBeVisible();
    await page2.getByRole("option", { name: "1080p60" }).click();
    const switchResponse = await qualitySwitchResponsePromise;
    expect(switchResponse.status()).toBe(200);

    await expect(page2.getByRole("textbox", { name: "Stream quality" })).toHaveValue("1080p60");
    await expect(page1.getByRole("textbox", { name: "Stream quality" })).toHaveValue("720p60");
    await waitForVideoPlayback(page2, "Page 2 (1080p60)");

    await expect.poll(async () => await fetchStreamViewerCount(baseUrl, "e2echan")).toBe(2);

    await expect
      .poll(async () => await fetchE2eStats(baseUrl))
      .toMatchObject({
        active_processes: 2,
        open_qualities: ["1080p60", "720p60"],
      });

    // 3. Return both pages to Dashboard -> verify viewer_count == 0 and active_processes == 0.
    await page1.getByRole("button", { name: "Back" }).click();
    await page2.getByRole("button", { name: "Back" }).click();

    await expect(page1.getByRole("button", { name: "Watch" })).toBeVisible();
    await expect(page2.getByRole("button", { name: "Watch" })).toBeVisible();

    await expect.poll(async () => await fetchStreamViewerCount(baseUrl, "e2echan")).toBe(0);
    await expect
      .poll(async () => await fetchE2eStats(baseUrl))
      .toMatchObject({
        active_processes: 0,
        open_qualities: [],
      });

    // 4. Quick Play phone-to-TV handoff: submit on Page 1 -> appears on Page 2 -> Remove on Page 2.
    await page1.getByLabel("Quick play URL").fill("https://twitch.tv/quicke2e");
    await page1.getByRole("button", { name: "Quick Play" }).click();

    await expect(page2.getByRole("heading", { name: "Quick Play" })).toBeVisible();
    await expect(page2.getByText("https://twitch.tv/quicke2e")).toBeVisible();
    await waitForVideoPlayback(page1, "Page 1 Quick Play");

    await page2.getByRole("button", { name: "Remove" }).click();
    await expect(page2.getByText("https://twitch.tv/quicke2e")).toHaveCount(0);

    await expect.poll(async () => (await fetchE2eStats(baseUrl)).active_processes).toBe(0);

    await expect(page1.getByRole("heading", { name: "Stream not found" })).toBeVisible();
    await page1.getByRole("button", { name: "Back to Dashboard" }).click();
    await expect(page1.getByText("https://twitch.tv/quicke2e")).toHaveCount(0);

    // 5. Offline stream detection: Quick Play https://twitch.tv/offline -> terminal overlay without looping.
    let offlineStreamRequests = 0;
    const countOfflineStreamRequests = (req: Request) => {
      if (req.url().includes("/stream.ts")) {
        offlineStreamRequests += 1;
      }
    };
    page1.on("request", countOfflineStreamRequests);

    const statsBeforeOffline = await fetchE2eStats(baseUrl);
    await page1.getByLabel("Quick play URL").fill("https://twitch.tv/offline");
    await page1.getByRole("button", { name: "Quick Play" }).click();

    await expect(page1.getByText("Stream is offline", { exact: true })).toBeVisible();
    await expect(page1.getByText("This stream appears to be offline right now.")).toBeVisible();

    const statsAtOffline = await fetchE2eStats(baseUrl);
    await page1.waitForTimeout(3000);
    const statsAfterWait = await fetchE2eStats(baseUrl);

    page1.off("request", countOfflineStreamRequests);

    expect(statsAtOffline.open_count).toBe(statsBeforeOffline.open_count);
    expect(statsAfterWait.open_count).toBe(statsAtOffline.open_count);
    expect(statsAfterWait.active_processes).toBe(0);
    expect(offlineStreamRequests).toBe(1);

    await page1.getByRole("button", { name: "Back to Dashboard" }).click();

    // 6. Restart e2e_server.py against same data_dir -> persisted favorite loads cleanly, ephemeral Quick Play does not.
    await server.stop();
    server = null;
    server = await startE2eServer(port, dataDir);

    await page2.reload();
    await expect(page2.getByText("Connected", { exact: true })).toBeVisible();
    await expect(page1.getByText("Connected", { exact: true })).toBeVisible();

    for (const page of [page1, page2]) {
      await expect(page.getByText("e2echan", { exact: true })).toBeVisible();
      await expect(page.getByRole("textbox", { name: "Quality for e2echan" })).toHaveValue(
        "720p60",
      );
      await expect(page.getByRole("button", { name: "Watch" })).toBeVisible();
      await expect(page.getByText("0 watching")).toBeVisible();
      await expect(page.getByText("https://twitch.tv/offline")).toHaveCount(0);
    }

    expect(await fetchE2eStats(baseUrl)).toEqual({
      open_count: 0,
      active_processes: 0,
      open_qualities: [],
    });
  } finally {
    await Promise.allSettled([desktopContext.close(), webosContext.close()]);
    if (server !== null) {
      await server.stop();
    }
    rmSync(dataDir, { recursive: true, force: true });
  }
});
