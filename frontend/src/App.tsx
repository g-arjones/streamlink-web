import { Button, Center, Loader, Paper, Stack, Text, Title } from "@mantine/core";
import { ArrowLeft } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { getHealth } from "./api/client";
import { useStreamsSocket } from "./api/useStreamsSocket";
import { Dashboard } from "./components/Dashboard";
import { VideoPlayer } from "./components/VideoPlayer";

function parseWatchStreamId(pathname: string): string | null {
  const match = /^\/watch\/([^/]+)\/?$/.exec(pathname);
  if (!match) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function parseWatchQuality(search: string): string | null {
  const quality = new URLSearchParams(search).get("quality")?.trim();
  return quality ? quality : null;
}

export function App() {
  const { streams, connected, initialized, upsertStream } = useStreamsSocket();
  const [lanUrls, setLanUrls] = useState<string[]>([]);
  const [watchStreamId, setWatchStreamId] = useState<string | null>(() =>
    parseWatchStreamId(window.location.pathname),
  );
  const [watchQuality, setWatchQuality] = useState<string | null>(() =>
    parseWatchQuality(window.location.search),
  );

  useEffect(() => {
    let cancelled = false;
    void getHealth()
      .then((health) => {
        if (!cancelled) {
          setLanUrls(health.lan_urls);
        }
      })
      .catch(() => {
        // LAN URLs are informational; ignore transient health check failures.
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const handlePopState = () => {
      setWatchStreamId(parseWatchStreamId(window.location.pathname));
      setWatchQuality(parseWatchQuality(window.location.search));
    };
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, []);

  const handleWatch = useCallback((streamId: string) => {
    const targetPath = `/watch/${encodeURIComponent(streamId)}`;
    if (window.location.pathname !== targetPath || window.location.search !== "") {
      window.history.pushState(null, "", targetPath);
    }
    setWatchStreamId(streamId);
    setWatchQuality(null);
  }, []);

  const handleBack = useCallback(() => {
    if (window.location.pathname !== "/" || window.location.search !== "") {
      window.history.pushState(null, "", "/");
    }
    setWatchStreamId(null);
    setWatchQuality(null);
  }, []);

  if (watchStreamId !== null) {
    const watchedStream = streams.find((stream) => stream.id === watchStreamId);
    if (watchedStream) {
      return (
        <VideoPlayer
          key={watchedStream.id}
          stream={watchedStream}
          initialQuality={watchQuality}
          onBack={handleBack}
        />
      );
    }

    return (
      <Center mih="100vh" p="xl">
        <Paper withBorder p="xl" radius="md" maw={460} w="100%">
          <Stack gap="md" align="center" ta="center">
            {!initialized ? (
              <>
                <Loader size="md" />
                <Title order={2} size="h3">
                  Loading stream...
                </Title>
                <Text size="sm" c="dimmed">
                  {connected ? "Waiting for stream state..." : "Connecting to server state..."}
                </Text>
              </>
            ) : (
              <>
                <Title order={2} size="h3">
                  Stream not found
                </Title>
                <Text size="sm" c="dimmed">
                  This stream may have been removed or deleted.
                </Text>
              </>
            )}
            <Button
              size="lg"
              variant="light"
              leftSection={<ArrowLeft size={18} />}
              onClick={handleBack}
            >
              Back to Dashboard
            </Button>
          </Stack>
        </Paper>
      </Center>
    );
  }

  return (
    <Dashboard
      streams={streams}
      connected={connected}
      lanUrls={lanUrls}
      onWatch={handleWatch}
      onStreamReady={upsertStream}
    />
  );
}
