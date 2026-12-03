import { Alert, Badge, Button, Card, Group, Select, Stack, Text, TextInput } from "@mantine/core";
import { AlertCircle, Play, Search } from "lucide-react";
import { useState } from "react";
import { probeUrl, quickPlay } from "../api/client";
import type { StreamMetadata } from "../api/types";
import { buildQualityOptions, getErrorMessage } from "./streamHelpers";

export interface QuickPlayBarProps {
  onWatch: (streamId: string) => void;
}

export function QuickPlayBar({ onWatch }: QuickPlayBarProps) {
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
      const nextOptions = buildQualityOptions(metadata.available_qualities, quality);
      if (!nextOptions.includes(quality)) {
        setQuality(nextOptions[0] ?? "best");
      }
    } catch (err) {
      setError(getErrorMessage(err, "Failed to probe stream URL"));
    } finally {
      setProbing(false);
    }
  }

  async function handleQuickPlay() {
    const trimmed = url.trim();
    if (!trimmed) {
      setError("Enter a stream URL to quick play");
      return;
    }

    setError(null);
    setLaunching(true);
    try {
      const stream = await quickPlay({ url: trimmed, quality });
      setUrl("");
      setProbedMetadata(null);
      onWatch(stream.id);
    } catch (err) {
      setError(getErrorMessage(err, "Failed to start quick play"));
    } finally {
      setLaunching(false);
    }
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

        <Group align="stretch" gap="sm" wrap="wrap">
          <TextInput
            aria-label="Quick play URL"
            placeholder="Paste any stream URL (Twitch, YouTube, Kick...)"
            value={url}
            onChange={(event) => {
              setUrl(event.currentTarget.value);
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
            size="lg"
            w={{ base: "100%", sm: 160 }}
            disabled={launching}
          />
          <Button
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
            size="lg"
            leftSection={<Play size={18} />}
            loading={launching}
            disabled={probing}
            onClick={handleQuickPlay}
          >
            Quick Play
          </Button>
        </Group>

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
