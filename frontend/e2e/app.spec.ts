import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page, type Request, type Response } from "@playwright/test";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const WEBOS_USER_AGENT =
  "Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/68.0.3440.106 Safari/537.36";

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

test("TV-first Cinema Spotlight & Standard Mode: D-pad navigation, live WS sync, per-viewer quality, channel strip, quick play handoff, offline detection, persistence, and mode toggle", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const port = await getFreePort();
  const dataDir = mkdtempSync(join(tmpdir(), "streamlink-web-e2e-"));
  let server: RunningServer | null = null;

  const desktopContext = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  });
  const webosContext = await browser.newContext({
    viewport: { width: 1536, height: 856 },
    userAgent: WEBOS_USER_AGENT,
  });

  try {
    server = await startE2eServer(port, dataDir);
    const { baseUrl } = server;

    const page1 = await desktopContext.newPage();
    const page2 = await webosContext.newPage();
    await Promise.all([page1.goto(baseUrl), page2.goto(baseUrl)]);

    // 1. Page 1 boots in Standard Mode; Page 2 (LG webOS Chrome 68 UA) boots in TV Mode.
    await expect(page1.locator(".app-shell")).toHaveAttribute("data-ui-mode", "standard");
    await expect(page2.locator(".app-shell")).toHaveAttribute("data-ui-mode", "tv");
    await expect(page1.getByRole("switch", { name: "TV Mode" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    await expect(page2.getByRole("switch", { name: "TV Mode" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await expect(page1.getByText("Connected", { exact: true })).toBeVisible();
    await expect(page2.getByText("Connected", { exact: true })).toBeVisible();

    // 2. Add favorite e2echan (720p60) via FavoriteModal on Page 1 -> live WS sync onto Page 2 TV Home.
    await page1.getByRole("button", { name: "Add Favorite" }).click();
    const dialog = page1.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("checkbox")).toHaveCount(0);
    await expect(dialog.getByLabel("Pipeline")).toHaveCount(0);

    await dialog.getByLabel(/^Stream URL/).fill("https://twitch.tv/e2echan");
    await dialog.getByRole("button", { name: "Probe" }).click();

    await expect(dialog.getByText("twitch", { exact: true })).toBeVisible();
    await expect(dialog.getByLabel("Name")).toHaveValue("e2echan");

    const qualitySelect = dialog.getByLabel("Quality");
    await expect(qualitySelect.locator("option")).toHaveText([
      "1080p60",
      "720p60",
      "best",
      "worst",
    ]);
    await qualitySelect.selectOption("720p60");
    await expect(qualitySelect).toHaveValue("720p60");

    await dialog.getByRole("button", { name: "Save Favorite" }).click();
    await expect(dialog).toBeHidden();

    await expect(
      page1.getByRole("heading", { level: 3, name: "e2echan", exact: true }),
    ).toBeVisible();
    await expect(page1.getByRole("button", { name: "Watch" })).toBeVisible();
    await expect(page1.getByRole("button", { name: "Start" })).toHaveCount(0);
    await expect(page1.getByRole("button", { name: "Stop" })).toHaveCount(0);

    const tvFavRegion = page2.getByRole("region", { name: "Favorites" });
    const tvFavCard1 = tvFavRegion.getByRole("button", { name: /\be2echan\b/ });
    await expect(
      page2.getByRole("heading", { level: 1, name: "e2echan", exact: true }),
    ).toBeVisible();
    await expect(page2.getByRole("button", { name: "Watch Now" })).toBeVisible();
    await expect(page2.getByRole("button", { name: "Start" })).toHaveCount(0);
    await expect(page2.getByRole("button", { name: "Stop" })).toHaveCount(0);
    await expect(tvFavCard1).toBeVisible();
    await expect(tvFavCard1).toHaveClass(/is-focused/);
    await expect(tvFavCard1).toBeFocused();

    // 3. Watch e2echan on Page 1 (click) and Page 2 (pure D-pad Enter on focused Favorite card).
    await Promise.all([
      page1.getByRole("button", { name: "Watch" }).click(),
      page2.keyboard.press("Enter"),
    ]);

    await Promise.all([
      waitForVideoPlayback(page1, "Page 1 (720p60)"),
      waitForVideoPlayback(page2, "Page 2 (720p60)"),
    ]);

    // 4. Verify webOS top-bar safe clearance on player-controls (y > 200) and no manual mode toggle.
    await page2.keyboard.press("ArrowUp");
    await expect(page2.getByTestId("player-controls")).toBeVisible();
    await expect(page2.getByRole("button", { name: /MPEG-TS|Native/ })).toHaveCount(0);
    const controlsBox = await page2.getByTestId("player-controls").boundingBox();
    expect(controlsBox).not.toBeNull();
    expect(controlsBox!.y).toBeGreaterThan(200);

    // 5. Switch Page 2's quality to 1080p60 via inline Quality pill bar while Page 1 stays on 720p60.
    await page2.keyboard.press("ArrowRight");
    await page2.keyboard.press("ArrowRight");
    await page2.keyboard.press("ArrowRight");
    await expect(page2.getByRole("button", { name: "Quality: 720p60" })).toBeFocused();

    await page2.keyboard.press("Enter");
    const qualityPillGroup = page2.getByRole("group", { name: "Stream quality" });
    await expect(qualityPillGroup).toBeVisible();
    await expect(
      qualityPillGroup.getByRole("button", { name: "720p60", exact: true }),
    ).toBeFocused();

    await page2.keyboard.press("ArrowLeft");
    await expect(
      qualityPillGroup.getByRole("button", { name: "1080p60", exact: true }),
    ).toBeFocused();

    const qualitySwitchResponsePromise = page2.waitForResponse(
      (res) => res.url().includes("/index.m3u8") && res.url().includes("quality=1080p60"),
    );
    await page2.keyboard.press("Enter");
    const switchResponse = await qualitySwitchResponsePromise;
    expect(switchResponse.status()).toBe(200);

    await page2.keyboard.press("ArrowUp");
    await expect(page2.getByRole("button", { name: "Quality: 1080p60" })).toBeVisible();
    await page1.keyboard.press("ArrowUp");
    await expect(page1.getByRole("button", { name: "Quality: 720p60" })).toBeVisible();
    await waitForVideoPlayback(page2, "Page 2 (1080p60)");

    await expect.poll(async () => await fetchStreamViewerCount(baseUrl, "e2echan")).toBe(2);

    await expect
      .poll(async () => await fetchE2eStats(baseUrl))
      .toMatchObject({
        active_processes: 2,
        open_qualities: ["1080p60", "720p60"],
      });

    // 6. Return Page 1 via Home button and Page 2 via layered Escape (hide OSD -> return to TV Home).
    await page1.keyboard.press("ArrowUp");
    await page1.getByRole("button", { name: "Home" }).click();

    await page2.keyboard.press("ArrowUp");
    await expect(page2.getByTestId("player-controls")).toHaveAttribute("aria-hidden", "false");
    await expect(page2.getByTestId("player-controls")).toHaveClass(/is-visible/);
    await page2.keyboard.press("Escape");
    await expect(page2.getByTestId("player-controls")).toHaveAttribute("aria-hidden", "true");
    await expect(page2.getByTestId("player-controls")).toHaveClass(/is-hidden/);
    await expect(page2.getByTestId("player-controls")).toHaveCSS("opacity", "0");
    await expect(page2.locator("video")).toBeVisible();
    await page2.keyboard.press("Escape");

    await expect(page1.getByRole("button", { name: "Watch" })).toBeVisible();
    await expect(page2.getByRole("button", { name: "Watch Now" })).toBeVisible();
    await expect(page2.locator("video")).toHaveCount(0);

    await expect.poll(async () => await fetchStreamViewerCount(baseUrl, "e2echan")).toBe(0);
    await expect
      .poll(async () => await fetchE2eStats(baseUrl))
      .toMatchObject({
        active_processes: 0,
        open_qualities: [],
      });

    // 7. Quick Play phone-to-TV handoff: submit on Page 1 -> top Quick Play strip above Hero on Page 2 -> Remove via D-pad.
    await page1.getByLabel("Quick play URL").fill("https://twitch.tv/quicke2e");
    await page1.getByRole("button", { name: "Quick Play" }).click();
    await waitForVideoPlayback(page1, "Page 1 Quick Play");

    const tvQuickPlaySection = page2.getByRole("region", { name: "Quick Play" });
    const tvHeroSection = page2.getByRole("region", { name: "Spotlight" });
    await expect(tvQuickPlaySection).toBeVisible();
    await expect(tvQuickPlaySection.getByRole("button", { name: /quicke2e/ })).toBeFocused();
    await expect(
      tvHeroSection.getByRole("heading", { level: 1, name: "quicke2e", exact: true }),
    ).toBeVisible();

    const qpBox = await tvQuickPlaySection.boundingBox();
    const heroBox = await tvHeroSection.boundingBox();
    expect(qpBox).not.toBeNull();
    expect(heroBox).not.toBeNull();
    expect(qpBox!.y).toBeLessThan(heroBox!.y);

    await page2.keyboard.press("ArrowDown");
    await expect(page2.getByRole("button", { name: "Watch Now" })).toBeFocused();
    await page2.keyboard.press("ArrowRight");
    await page2.keyboard.press("ArrowRight");
    await page2.keyboard.press("ArrowRight");
    await expect(page2.getByRole("button", { name: "Remove" })).toBeFocused();
    await page2.keyboard.press("Enter");

    await expect(page2.getByRole("region", { name: "Quick Play" })).toHaveCount(0);
    await expect(
      page2.getByRole("heading", { level: 1, name: "e2echan", exact: true }),
    ).toBeVisible();

    await expect.poll(async () => (await fetchE2eStats(baseUrl)).active_processes).toBe(0);

    await expect(page1.getByRole("heading", { name: "Stream not found" })).toBeVisible();
    await page1.getByRole("button", { name: "Back to Home" }).click();
    await expect(page1.getByText("https://twitch.tv/quicke2e")).toHaveCount(0);

    // 8. Add second favorite (e2echan2), watch on Page 2, open Quick-Switch Channel Strip via ArrowDown, zap with ArrowRight + Enter, and return directly to TV Home.
    await page1.getByRole("button", { name: "Add Favorite" }).click();
    const dialog2 = page1.getByRole("dialog");
    await expect(dialog2).toBeVisible();
    await dialog2.getByLabel(/^Stream URL/).fill("https://twitch.tv/e2echan2");
    await dialog2.getByRole("button", { name: "Probe" }).click();
    await expect(dialog2.getByLabel("Name")).toHaveValue("e2echan2");
    await dialog2.getByRole("button", { name: "Save Favorite" }).click();
    await expect(dialog2).toBeHidden();

    const tvFavCard2 = tvFavRegion.getByRole("button", { name: /\be2echan2\b/ });
    await expect(tvFavCard2).toBeVisible();
    await expect(tvFavCard1).toBeFocused();

    await page2.keyboard.press("Enter");
    await expect(
      page2.getByRole("heading", { level: 2, name: "e2echan", exact: true }),
    ).toBeVisible();
    await waitForVideoPlayback(page2, "Page 2 (e2echan before channel switch)");

    await page2.keyboard.press("ArrowDown");
    const channelStrip = page2.getByRole("region", { name: "Quick-Switch Channels" });
    await expect(channelStrip).toBeVisible();
    await expect(channelStrip.getByRole("button", { name: /\be2echan\b/ })).toBeFocused();

    await page2.keyboard.press("ArrowRight");
    await expect(channelStrip.getByRole("button", { name: /\be2echan2\b/ })).toBeFocused();
    await page2.keyboard.press("Enter");

    await expect(page2).toHaveURL(/\/watch\//);
    await expect(
      page2.getByRole("heading", { level: 2, name: "e2echan2", exact: true }),
    ).toBeVisible();
    await expect(page2.getByRole("region", { name: "Quick-Switch Channels" })).toHaveCount(0);
    await waitForVideoPlayback(page2, "Page 2 (e2echan2 after channel switch)");

    await expect.poll(async () => await fetchStreamViewerCount(baseUrl, "e2echan")).toBe(0);
    await expect.poll(async () => await fetchStreamViewerCount(baseUrl, "e2echan2")).toBe(1);

    await page2.keyboard.press("ArrowUp");
    await page2.keyboard.press("ArrowLeft");
    await expect(page2.getByRole("button", { name: "Home" })).toBeFocused();
    await page2.keyboard.press("Enter");

    await expect(page2).toHaveURL(/\/$/);
    await expect(page2.getByRole("button", { name: "Watch Now" })).toBeVisible();
    await expect(page2.locator("video")).toHaveCount(0);
    await expect.poll(async () => await fetchStreamViewerCount(baseUrl, "e2echan2")).toBe(0);
    await expect.poll(async () => (await fetchE2eStats(baseUrl)).active_processes).toBe(0);

    // 9. Offline detection, restart server persistence, and TV Mode switch toggle on Page 1.
    let offlineStreamRequests = 0;
    const countOfflineStreamRequests = (req: Request) => {
      if (req.url().includes("/index.m3u8")) {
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

    await page1.getByRole("button", { name: "Back to Home" }).click();

    // Restart e2e_server.py against same data_dir -> persisted favorites load cleanly, ephemeral Quick Play does not.
    await server.stop();
    server = null;
    server = await startE2eServer(port, dataDir);

    await page2.reload();
    await expect(page2.locator(".app-shell")).toHaveAttribute("data-ui-mode", "tv");
    await expect(page2.getByText("Connected", { exact: true })).toBeVisible();
    await expect(page1.getByText("Connected", { exact: true })).toBeVisible();

    const stdCard1 = page1
      .locator("article.std-card")
      .filter({ has: page1.getByRole("heading", { level: 3, name: "e2echan", exact: true }) });
    const stdCard2 = page1
      .locator("article.std-card")
      .filter({ has: page1.getByRole("heading", { level: 3, name: "e2echan2", exact: true }) });
    await expect(stdCard1.getByLabel("Quality for e2echan")).toHaveValue("720p60");
    await expect(stdCard1.getByRole("button", { name: "Watch" })).toBeVisible();
    await expect(stdCard1.getByText("0 watching")).toBeVisible();
    await expect(stdCard2.getByLabel("Quality for e2echan2")).toHaveValue("best");
    await expect(stdCard2.getByRole("button", { name: "Watch" })).toBeVisible();
    await expect(stdCard2.getByText("0 watching")).toBeVisible();
    await expect(page1.getByText("https://twitch.tv/offline")).toHaveCount(0);

    await expect(
      page2.getByRole("heading", { level: 1, name: "e2echan", exact: true }),
    ).toBeVisible();
    await expect(page2.getByRole("button", { name: "Watch Now" })).toBeVisible();
    await expect(tvFavCard1).toBeVisible();
    await expect(tvFavCard1).toContainText("720p60");
    await expect(tvFavCard1).toContainText("0 watching");
    await expect(tvFavCard2).toBeVisible();
    await expect(tvFavCard2).toContainText("best");
    await expect(tvFavCard2).toContainText("0 watching");
    await expect(page2.getByText("https://twitch.tv/offline")).toHaveCount(0);

    expect(await fetchE2eStats(baseUrl)).toEqual({
      open_count: 0,
      active_processes: 0,
      open_qualities: [],
    });

    // Flipping the TV Mode switch on Page 1 toggles between Standard Mode and TV Mode.
    const page1ModeSwitch = page1.getByRole("switch", { name: "TV Mode" });
    await expect(page1ModeSwitch).toHaveAttribute("aria-checked", "false");
    await page1ModeSwitch.click();
    await expect(page1.locator(".app-shell")).toHaveAttribute("data-ui-mode", "tv");
    await expect(page1.getByRole("switch", { name: "TV Mode" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await expect(page1.getByRole("button", { name: "Watch Now" })).toBeVisible();

    await page1.getByRole("switch", { name: "TV Mode" }).click();
    await expect(page1.locator(".app-shell")).toHaveAttribute("data-ui-mode", "standard");
    await expect(page1.getByRole("switch", { name: "TV Mode" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    await expect(page1.getByRole("button", { name: "Add Favorite" })).toBeVisible();

    // 10. Both players share one HLS session for the same stream and quality.
    const streamsRes = await fetch(`${baseUrl}/api/streams`);
    expect(streamsRes.ok).toBe(true);
    const persistedStreams = (await streamsRes.json()) as Array<{
      id: string;
      name: string;
      hls_live_sync_seconds: number;
      hls_url: string;
    }>;
    const targetStream = persistedStreams.find((s) => s.name === "e2echan");
    expect(targetStream).toBeDefined();
    const targetId = targetStream!.id;
    expect(targetStream!.hls_live_sync_seconds).toBe(7.5);
    expect(targetStream!.hls_url).toBe(`/streams/${targetId}/index.m3u8`);

    const page1StreamResponses: number[] = [];
    const page2StreamResponses: number[] = [];
    let unexpectedTsRequests = 0;
    const onPage1Response = (res: Response) => {
      if (res.url().includes(`/streams/${targetId}/index.m3u8`)) {
        page1StreamResponses.push(res.status());
      } else if (res.url().includes(`/streams/${targetId}/stream.ts`)) {
        unexpectedTsRequests += 1;
      }
    };
    const onPage2Response = (res: Response) => {
      if (res.url().includes(`/streams/${targetId}/index.m3u8`)) {
        page2StreamResponses.push(res.status());
      } else if (res.url().includes(`/streams/${targetId}/stream.ts`)) {
        unexpectedTsRequests += 1;
      }
    };
    page1.on("response", onPage1Response);
    page2.on("response", onPage2Response);

    await expect(tvFavCard1).toBeFocused();
    await Promise.all([
      stdCard1.getByRole("button", { name: "Watch" }).click(),
      page2.keyboard.press("Enter"),
    ]);

    await Promise.all([
      waitForVideoPlayback(page1, "Page 1 fMP4 HLS playback"),
      waitForVideoPlayback(page2, "Page 2 webOS-UA fMP4 HLS playback"),
    ]);

    page1.off("response", onPage1Response);
    page2.off("response", onPage2Response);

    expect(page1StreamResponses).toContain(200);
    expect(page2StreamResponses).toContain(200);
    expect(unexpectedTsRequests).toBe(0);
    await expect.poll(async () => await fetchStreamViewerCount(baseUrl, "e2echan")).toBe(1);
    await expect.poll(async () => (await fetchE2eStats(baseUrl)).active_processes).toBe(1);

    await page1.keyboard.press("ArrowUp");
    await page1.getByRole("button", { name: "Home" }).click();
    await expect.poll(async () => (await fetchE2eStats(baseUrl)).active_processes).toBe(1);
    const stillPlaying = page2.locator("video");
    const lastTime = await stillPlaying.evaluate((video: HTMLVideoElement) => video.currentTime);
    await waitForVideoPlayback(page2, "second viewer after first exits", lastTime + 1);
    await page2.keyboard.press("ArrowUp");
    await expect(page2.getByTestId("player-controls")).toHaveAttribute("aria-hidden", "false");
    await page2.keyboard.press("Escape");
    await page2.keyboard.press("Escape");

    await expect(stdCard1.getByRole("button", { name: "Watch" })).toBeVisible();
    await expect(page2.getByRole("button", { name: "Watch Now" })).toBeVisible();
    await expect.poll(async () => await fetchStreamViewerCount(baseUrl, "e2echan")).toBe(0);
    await expect.poll(async () => (await fetchE2eStats(baseUrl)).active_processes).toBe(0);

    // Exercise live on-demand HLS playlist, initialization file, media fragment, viewer_count, and release cleanup.
    const hlsPlaylistRes = await fetch(
      `${baseUrl}/streams/${targetId}/index.m3u8?quality=1080p60&client=e2e-ios`,
    );
    expect(hlsPlaylistRes.status).toBe(200);
    const playlistText = await hlsPlaylistRes.text();
    expect(playlistText).toContain("#EXT-X-START:");
    const initPath = playlistText.match(/#EXT-X-MAP:URI="([^"]+init\.mp4)"/)?.[1];
    expect(initPath).toBeTruthy();
    const init = await fetch(`${baseUrl}/streams/${targetId}/${initPath}`);
    expect(Buffer.from(await init.arrayBuffer()).toString("ascii", 4, 8)).toBe("ftyp");
    const segmentMatch = playlistText.match(/^(hls\/[^/\s]+\/seg_00000\.m4s)$/m);
    expect(segmentMatch).not.toBeNull();
    const firstSegmentPath = segmentMatch![1];

    const segRes = await fetch(`${baseUrl}/streams/${targetId}/${firstSegmentPath}`);
    expect(segRes.status).toBe(200);
    const segBytes = new Uint8Array(await segRes.arrayBuffer());
    expect(segBytes.length).toBeGreaterThanOrEqual(188);
    expect(Buffer.from(segBytes).includes("moof")).toBe(true);

    await expect.poll(async () => await fetchStreamViewerCount(baseUrl, "e2echan")).toBe(1);
    await expect.poll(async () => (await fetchE2eStats(baseUrl)).active_processes).toBe(1);

    const releaseRes = await fetch(
      `${baseUrl}/streams/${targetId}/hls/release?quality=1080p60&client=e2e-ios`,
      { method: "POST" },
    );
    expect(releaseRes.status).toBe(204);

    await expect.poll(async () => (await fetchE2eStats(baseUrl)).active_processes).toBe(0);
    await expect.poll(async () => await fetchStreamViewerCount(baseUrl, "e2echan")).toBe(0);
  } finally {
    await Promise.allSettled([desktopContext.close(), webosContext.close()]);
    if (server !== null) {
      await server.stop();
    }
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("numeric TV tuning and live channel edits preserve playback and focus", async ({
  browser,
}) => {
  const dataDir = mkdtempSync(join(tmpdir(), "streamlink-web-channels-"));
  const server = await startE2eServer(await getFreePort(), dataDir);
  const desktop = await browser.newPage();
  const tv = await browser.newPage({
    userAgent: WEBOS_USER_AGENT.replace("68.0.3440.106", "79.0.3945.130"),
    viewport: { width: 1280, height: 720 },
  });
  try {
    const { baseUrl } = server;
    for (const [name, channel_number] of [
      ["Alpha", 100],
      ["Beta", 200],
      ["Gamma", 201],
    ] as const) {
      const response = await desktop.request.post(baseUrl + "/api/streams", {
        data: { name, channel_number, url: "https://twitch.tv/" + name.toLowerCase() },
      });
      expect(response.ok()).toBe(true);
    }
    await Promise.all([desktop.goto(baseUrl), tv.goto(baseUrl)]);
    const rail = tv.getByRole("region", { name: "Favorites" });
    const alpha = rail.getByRole("button", { name: /Alpha/ });
    await expect(alpha).toBeFocused();
    const edit = async (name: string, number: string) => {
      await desktop.getByRole("button", { name: "Edit " + name }).click();
      await desktop.getByLabel("Channel number").fill(number);
    };
    await edit("Alpha", "300");
    await desktop.getByRole("button", { name: "Save Changes" }).click();
    await expect(rail.getByRole("button").first()).toContainText("Beta");
    await expect(alpha).toBeFocused();

    await edit("Alpha", "200");
    await expect(desktop.getByText(/move 2 channels/)).toBeVisible();
    await desktop.getByRole("button", { name: "Save Changes" }).click();
    await expect(alpha).toContainText("CH 200");
    await expect(rail.getByRole("button", { name: /Gamma/ })).toContainText("CH 202");
    await expect(alpha).toBeFocused();

    await tv.keyboard.press("2");
    await expect(tv.getByRole("status")).toContainText("CH 2");
    await tv.keyboard.press("0");
    await tv.keyboard.press("1");
    const osd = tv.locator(".cinema-player__scrim-head");
    await expect(osd).toContainText("Beta");
    await waitForVideoPlayback(tv, "Numeric channel 201");
    const first = await fetchE2eStats(baseUrl);
    await tv.keyboard.press("ArrowDown");
    const strip = tv.getByRole("region", { name: "Quick-Switch Channels" });
    const beta = strip.getByRole("button", { name: /Beta/ });
    await expect(beta).toBeFocused();
    await edit("Beta", "101");
    await desktop.getByRole("button", { name: "Save Changes" }).click();
    await expect(osd).toContainText("CH 101");
    await expect(beta).toBeFocused();
    await expect(strip.getByRole("button").first()).toContainText("Beta");
    expect((await fetchE2eStats(baseUrl)).open_count).toBe(first.open_count);
    await tv.keyboard.press("PageUp");
    await expect(osd).toContainText("Alpha");
    await tv.keyboard.press("0");
    await expect(osd).toContainText("Beta");
  } finally {
    await Promise.all([desktop.close(), tv.close()]);
    await server.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("HLS catches up after starvation and preserves a deliberate pause until Go Live or expiry", async ({
  page,
}) => {
  test.setTimeout(100_000);
  const dir = mkdtempSync(join(tmpdir(), "streamlink-web-sync-"));
  const server = await startE2eServer(await getFreePort(), dir);
  const { baseUrl } = server;
  let gate: Promise<void> | undefined;
  let releaseFragments: () => void = () => {};
  const holdFragments = () => {
    gate = new Promise<void>((resolve) => {
      releaseFragments = resolve;
    });
  };
  await page.route("**/*.m4s", async (route) => {
    await gate;
    // Catch-up seeks can abort requests that are no longer relevant.
    if (!route.request().failure()) await route.continue();
  });
  try {
    const created = await page.request.post(baseUrl + "/api/streams", {
      data: { name: "Live", url: "https://twitch.tv/live" },
    });
    const { id } = await created.json();
    await page.goto(baseUrl + "/watch/" + id);
    await waitForVideoPlayback(page, "Live");
    const video = page.locator("video");
    const time = () => video.evaluate((v: HTMLVideoElement) => v.currentTime);
    const source = () => video.evaluate((v: HTMLVideoElement) => v.currentSrc);
    const initialSource = await source();
    expect(initialSource).toMatch(/^blob:/);
    const status = page.locator(".cinema-player__stats-pill");

    holdFragments();
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeLessThan(3);
    const stalledAt = await time();
    // Exceed the ten-second threshold while playlist refreshes still arrive.
    await expect.poll(time, { timeout: 16_000 }).toBeGreaterThan(stalledAt + 3);
    const jumpedTo = await time();
    releaseFragments();
    await waitForVideoPlayback(page, "Automatic catch-up", jumpedTo + 0.5);
    await expect(status).toContainText("LIVE");
    expect(await source()).toBe(initialSource);

    await page.keyboard.press("ArrowUp");
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    await expect(status).toContainText("PAUSED");
    const pausedAt = await time();
    await page.waitForTimeout(11_000);
    expect(await time()).toBeCloseTo(pausedAt, 1);
    await page.getByRole("button", { name: "Play", exact: true }).click();
    await waitForVideoPlayback(page, "Resume at 1×", pausedAt + 2);
    expect(await time()).toBeLessThan(pausedAt + 4);
    expect(await video.evaluate((v: HTMLVideoElement) => v.playbackRate)).toBe(1);
    await expect(status).toContainText("DELAYED");
    const beforeLive = await time();
    await page.getByRole("button", { name: "Go Live" }).click();
    await waitForVideoPlayback(page, "Go Live", beforeLive + 5);
    await expect(status).toContainText("LIVE");

    // Shorten only the test playlist to simulate a pause past retained history.
    holdFragments();
    await page.keyboard.press("ArrowUp");
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    const oldPosition = await time();
    const bufferEnd = await video.evaluate((v: HTMLVideoElement) =>
      v.buffered.end(v.buffered.length - 1),
    );
    let start = 0;
    await page.route("**/index.m3u8?*", async (route) => {
      const response = await route.fetch();
      const [header, ...segments] = (await response.text()).split("#EXTINF:");
      const sequence = Number(header.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/)?.[1]);
      const first = sequence + segments.length - 3;
      // Test source has two-second segments and starts at sequence zero.
      start = first * 2;
      const body =
        header.replace(/#EXT-X-MEDIA-SEQUENCE:\d+/, "#EXT-X-MEDIA-SEQUENCE:" + first) +
        "#EXTINF:" +
        segments.slice(-3).join("#EXTINF:");
      await route.fulfill({ response, body });
    });
    await expect.poll(() => start).toBeGreaterThan(bufferEnd + 1);
    // Keep the last requested fragment blocked until Play checks availability.
    // Otherwise that fragment can bridge the gap before the play event.
    await page.getByRole("button", { name: "Play", exact: true }).click();
    await expect(status).toContainText("LIVE", { timeout: 3000 });
    releaseFragments();
    await waitForVideoPlayback(page, "Expired pause", oldPosition + 4);
    await expect(status).toContainText("LIVE");
    expect(await source()).toBe(initialSource);
    expect((await fetchE2eStats(baseUrl)).open_count).toBe(1);
  } finally {
    releaseFragments();
    await page.close();
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("favorite probe survives restart", async ({ browser, page }) => {
  const port = await getFreePort();
  const dataDir = mkdtempSync(join(tmpdir(), "streamlink-web-probe-"));
  const tv = await browser.newPage({ userAgent: WEBOS_USER_AGENT });
  let server: RunningServer | undefined;
  try {
    server = await startE2eServer(port, dataDir);
    const { baseUrl } = server;
    const pages = [page, tv];
    await Promise.all(pages.map((p) => p.goto(baseUrl)));
    for (const p of pages) await expect(p.getByText("Connected", { exact: true })).toBeVisible();
    const posts: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST") posts.push(new URL(request.url()).pathname);
    });
    const url = "https://twitch.tv/e2echan";
    await page.getByRole("button", { name: "Add Favorite" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel(/^Stream URL/).fill(url);
    const response = page.waitForResponse(baseUrl + "/api/probe");
    await dialog.getByRole("button", { name: "Probe" }).click();
    const probe = await (await response).json();
    await expect(dialog.getByLabel("Name")).toHaveValue("e2echan");
    await dialog.getByLabel("Name").fill("Mine");
    await dialog.getByLabel("Quality").selectOption("720p60");
    await dialog.getByRole("button", { name: "Save Favorite" }).click();
    await expect(dialog).toBeHidden();

    async function checkFavorite() {
      const listed = await (await page.request.get(baseUrl + "/api/streams")).json();
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ url, name: "Mine", quality: "720p60" });
      expect(listed[0].last_metadata).toEqual(probe);
      for (const p of pages) {
        await expect(p.getByRole("heading", { name: "Mine", exact: true })).toBeVisible();
        await expect(p.getByText("E2E Live Test Stream", { exact: true })).toBeVisible();
      }
    }
    await checkFavorite();
    await Promise.all(pages.map((p) => p.reload()));
    await checkFavorite();
    await server.stop();
    server = await startE2eServer(port, dataDir);
    await Promise.all(pages.map((p) => p.reload()));
    await checkFavorite();
    await page.getByRole("button", { name: "Edit Mine" }).click();
    for (const label of ["twitch", "e2echan", "Testing"])
      await expect(dialog.getByText(label, { exact: true })).toBeVisible();
    await expect(dialog.getByLabel("Quality").locator("option")).toHaveText([
      "1080p60",
      "720p60",
      "best",
      "worst",
    ]);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    expect(posts).toEqual(["/api/probe", "/api/streams"]);
    const secondUrl = "https://twitch.tv/partial";
    const result = await page.request.post(baseUrl + "/api/streams", {
      data: { name: "Partial", url: secondUrl, last_metadata: { plugin: "twitch" } },
    });
    expect(result.status()).toBe(201);
    await tv.getByRole("button", { name: /Partial/ }).focus();
    for (const p of pages) await expect(p.getByText(secondUrl, { exact: true })).toBeVisible();
  } finally {
    await tv.close();
    await server?.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
