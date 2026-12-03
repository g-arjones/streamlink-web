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

export function App() {
  const { streams, connected, initialized } = useStreamsSocket();
  const [lanUrls, setLanUrls] = useState<string[]>([]);
  const [watchStreamId, setWatchStreamId] = useState<string | null>(() =>
    parseWatchStreamId(window.location.pathname),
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
    };
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, []);

  const handleWatch = useCallback((streamId: string) => {
    const targetPath = `/watch/${encodeURIComponent(streamId)}`;
    if (window.location.pathname !== targetPath) {
      window.history.pushState(null, "", targetPath);
    }
    setWatchStreamId(streamId);
  }, []);

  const handleBack = useCallback(() => {
    if (window.location.pathname !== "/") {
      window.history.pushState(null, "", "/");
    }
    setWatchStreamId(null);
  }, []);

  if (watchStreamId !== null) {
    const watchedStream = streams.find((stream) => stream.id === watchStreamId);
    if (watchedStream) {
      return <VideoPlayer key={watchedStream.id} stream={watchedStream} onBack={handleBack} />;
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
                  This stream may have been stopped or deleted.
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
    <Dashboard streams={streams} connected={connected} lanUrls={lanUrls} onWatch={handleWatch} />
  );
}
