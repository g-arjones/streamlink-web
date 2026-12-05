import { ActionIcon, Alert, Badge, Button, Card, Group, Select, Stack, Text } from "@mantine/core";
import { AlertCircle, Pencil, RefreshCw, Trash2, Tv, Users } from "lucide-react";
import { useState } from "react";
import { deleteStream, probeStream, updateStream } from "../api/client";
import type { StreamView } from "../api/types";
import { buildQualityOptions, getErrorMessage } from "./streamHelpers";

type BusyAction = "probe" | "quality" | "delete" | null;

export interface StreamCardProps {
  stream: StreamView;
  onWatch: (streamId: string) => void;
  onEdit: (stream: StreamView) => void;
}

export function StreamCard({ stream, onWatch, onEdit }: StreamCardProps) {
  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const [error, setError] = useState<string | null>(null);

  const qualityOptions = buildQualityOptions(
    stream.last_metadata?.available_qualities,
    stream.quality,
  );
  const metaParts = [
    stream.last_metadata?.author,
    stream.last_metadata?.category,
    stream.last_metadata?.plugin,
  ].filter((part): part is string => Boolean(part));

  async function runAction(action: Exclude<BusyAction, null>, task: () => Promise<unknown>) {
    setError(null);
    setBusyAction(action);
    try {
      await task();
    } catch (err) {
      setError(getErrorMessage(err, `Failed to ${action} stream`));
    } finally {
      setBusyAction(null);
    }
  }

  function handleQualityChange(nextQuality: string | null) {
    if (!nextQuality || nextQuality === stream.quality) {
      return;
    }
    void runAction("quality", () => updateStream(stream.id, { quality: nextQuality }));
  }

  return (
    <Card withBorder padding="lg" radius="md">
      <Stack gap="sm" justify="space-between" h="100%">
        <Stack gap="xs">
          <Text fw={700} size="lg" lineClamp={1}>
            {stream.name}
          </Text>

          {stream.last_metadata?.title ? (
            <Text fw={500} size="sm" lineClamp={2}>
              {stream.last_metadata.title}
            </Text>
          ) : (
            <Text size="sm" c="dimmed" lineClamp={1}>
              {stream.url}
            </Text>
          )}

          {metaParts.length > 0 && (
            <Text size="xs" c="dimmed" lineClamp={1}>
              {metaParts.join(" • ")}
            </Text>
          )}

          <Group gap="xs" wrap="wrap">
            <Badge
              variant={stream.viewer_count > 0 ? "light" : "outline"}
              color={stream.viewer_count > 0 ? "green" : "gray"}
              leftSection={<Users size={12} />}
              size="md"
            >
              {stream.viewer_count} watching
            </Badge>
            <Badge variant="outline" color="blue" size="md">
              {stream.player_mode}
            </Badge>
          </Group>

          {error && (
            <Alert color="red" icon={<AlertCircle size={16} />} p="xs">
              {error}
            </Alert>
          )}
        </Stack>

        <Stack gap="xs">
          <Group gap="xs" align="center" wrap="nowrap">
            <Select
              aria-label={`Quality for ${stream.name}`}
              data={qualityOptions}
              value={stream.quality}
              onChange={handleQualityChange}
              allowDeselect={false}
              comboboxProps={{ transitionProps: { duration: 0 } }}
              size="md"
              style={{ flex: 1 }}
              disabled={busyAction !== null}
            />
            <ActionIcon
              aria-label={`Refresh metadata for ${stream.name}`}
              title="Refresh metadata"
              variant="light"
              size="xl"
              loading={busyAction === "probe"}
              disabled={busyAction !== null && busyAction !== "probe"}
              onClick={() => void runAction("probe", () => probeStream(stream.id))}
            >
              <RefreshCw size={18} />
            </ActionIcon>
          </Group>

          <Group gap="xs" wrap="nowrap">
            <Button
              size="md"
              leftSection={<Tv size={18} />}
              style={{ flex: 1 }}
              onClick={() => onWatch(stream.id)}
            >
              Watch
            </Button>

            <ActionIcon
              aria-label={`Edit ${stream.name}`}
              title={`Edit ${stream.name}`}
              variant="subtle"
              size="xl"
              disabled={busyAction !== null}
              onClick={() => onEdit(stream)}
            >
              <Pencil size={18} />
            </ActionIcon>
            <ActionIcon
              aria-label={`Delete ${stream.name}`}
              title={`Delete ${stream.name}`}
              color="red"
              variant="subtle"
              size="xl"
              loading={busyAction === "delete"}
              disabled={busyAction !== null && busyAction !== "delete"}
              onClick={() => void runAction("delete", () => deleteStream(stream.id))}
            >
              <Trash2 size={18} />
            </ActionIcon>
          </Group>
        </Stack>
      </Stack>
    </Card>
  );
}
