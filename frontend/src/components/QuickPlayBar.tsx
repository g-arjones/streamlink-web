import { Alert, Badge, Button, Card, Group, Select, Stack, Text, TextInput } from "@mantine/core";
import { AlertCircle, Play, Search } from "lucide-react";
import { useState, type FormEvent } from "react";
import { probeUrl, quickPlay } from "../api/client";
import type { StreamMetadata, StreamView } from "../api/types";
import { buildQualityOptions, getErrorMessage, resolveSupportedQuality } from "./streamHelpers";

export interface QuickPlayBarProps {
  onWatch: (streamId: string) => void;
  onStreamReady?: (stream: StreamView) => void;
}

export function QuickPlayBar({ onWatch, onStreamReady }: QuickPlayBarProps) {
  const [url, setUrl] = useState("");
  const [quality, setQuality] = useState("best");
  const [probedMetadata, setProbedMetadata] = useState<StreamMetadata | null>(null);
  const [probing, setProbing] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const qualityOptions = buildQualityOptions(probedMetadata?.available_qualities, quality);

  async function handleProbe() {
    const trimmed = url.trim();
    if (!trimmed) {
      setError("Enter a stream URL to inspect");
      return;
    }

    setError(null);
    setProbing(true);
    try {
      const metadata = await probeUrl({ url: trimmed });
      setProbedMetadata(metadata);
      setQuality((current) => resolveSupportedQuality(current, metadata.available_qualities));
    } catch (err) {
      setError(getErrorMessage(err, "Failed to probe stream URL"));
    } finally {
      setProbing(false);
    }
  }

  async function handleQuickPlay() {
    if (probing || launching) {
      return;
    }
    const trimmed = url.trim();
    if (!trimmed) {
      setError("Enter a stream URL to quick play");
      return;
    }

    setError(null);
    setLaunching(true);
    try {
      const probedName = probedMetadata?.author?.trim() || probedMetadata?.title?.trim();
      const stream = await quickPlay({
        url: trimmed,
        quality,
        ...(probedName ? { name: probedName } : {}),
      });
      setUrl("");
      setProbedMetadata(null);
      onStreamReady?.(stream);
      onWatch(stream.id);
    } catch (err) {
      setError(getErrorMessage(err, "Failed to start quick play"));
    } finally {
      setLaunching(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void handleQuickPlay();
  }

  return (
    <Card withBorder padding="lg" radius="md">
      <Stack gap="sm">
        <Group justify="space-between" align="center">
          <Text fw={700} size="lg">
            Quick Play
          </Text>
          {probedMetadata && (
            <Group gap="xs">
              <Badge variant="light" color="blue">
                {probedMetadata.plugin}
              </Badge>
              {probedMetadata.author && <Badge variant="outline">{probedMetadata.author}</Badge>}
              {probedMetadata.title && (
                <Text size="sm" c="dimmed" lineClamp={1}>
                  {probedMetadata.title}
                </Text>
              )}
            </Group>
          )}
        </Group>

        <form onSubmit={handleSubmit}>
          <Group align="stretch" gap="sm" wrap="wrap">
            <TextInput
              aria-label="Quick play URL"
              placeholder="Paste any stream URL (Twitch, YouTube, Kick...)"
              value={url}
              onChange={(event) => {
                setUrl(event.currentTarget.value);
                if (probedMetadata) {
                  setProbedMetadata(null);
                }
                if (error) {
                  setError(null);
                }
              }}
              size="lg"
              style={{ flex: 1, minWidth: 260 }}
              disabled={launching}
            />
            <Select
              aria-label="Quick play quality"
              data={qualityOptions}
              value={quality}
              onChange={(value) => setQuality(value ?? "best")}
              allowDeselect={false}
              comboboxProps={{ transitionProps: { duration: 0 } }}
              size="lg"
              w={{ base: "100%", sm: 160 }}
              disabled={launching}
            />
            <Button
              type="button"
              variant="light"
              size="lg"
              leftSection={<Search size={18} />}
              loading={probing}
              disabled={launching}
              onClick={handleProbe}
            >
              Inspect
            </Button>
            <Button
              type="submit"
              size="lg"
              leftSection={<Play size={18} />}
              loading={launching}
              disabled={probing}
            >
              Quick Play
            </Button>
          </Group>
        </form>

        {error && (
          <Alert
            color="red"
            icon={<AlertCircle size={18} />}
            withCloseButton
            onClose={() => setError(null)}
          >
            {error}
          </Alert>
        )}
      </Stack>
    </Card>
  );
}
