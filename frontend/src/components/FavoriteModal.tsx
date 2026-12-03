import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Group,
  Modal,
  Select,
  Stack,
  Text,
  TextInput,
} from "@mantine/core";
import { AlertCircle, Search } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { createStream, probeUrl, updateStream } from "../api/client";
import type { StreamMetadata, StreamView } from "../api/types";
import {
  PIPELINE_OPTIONS,
  buildQualityOptions,
  getErrorMessage,
  resolveSupportedQuality,
} from "./streamHelpers";

export interface FavoriteModalProps {
  opened: boolean;
  onClose: () => void;
  stream?: StreamView | null;
  onSaved?: (stream: StreamView) => void;
}

export function FavoriteModal({ opened, onClose, stream = null, onSaved }: FavoriteModalProps) {
  const isEdit = stream !== null;

  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [quality, setQuality] = useState("best");
  const [pipeline, setPipeline] = useState("direct_ts");
  const [startImmediately, setStartImmediately] = useState(false);
  const [probedMetadata, setProbedMetadata] = useState<StreamMetadata | null>(null);
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!opened) {
      return;
    }
    setUrl(stream?.url ?? "");
    setName(stream?.name ?? "");
    setQuality(stream?.quality ?? "best");
    setPipeline(stream?.pipeline ?? "direct_ts");
    setStartImmediately(false);
    setProbedMetadata(stream?.last_metadata ?? null);
    setError(null);
  }, [opened, stream]);

  const qualityOptions = buildQualityOptions(probedMetadata?.available_qualities, quality);

  async function handleProbe() {
    const trimmed = url.trim();
    if (!trimmed) {
      setError("Enter a stream URL before probing");
      return;
    }

    setError(null);
    setProbing(true);
    try {
      const metadata = await probeUrl({ url: trimmed });
      setProbedMetadata(metadata);
      if (!name.trim()) {
        const autoName = metadata.author?.trim() || metadata.title?.trim() || "";
        if (autoName) {
          setName(autoName);
        }
      }
      setQuality((current) => resolveSupportedQuality(current, metadata.available_qualities));
    } catch (err) {
      setError(getErrorMessage(err, "Failed to probe stream URL"));
    } finally {
      setProbing(false);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedUrl = url.trim();
    if (!trimmedUrl) {
      setError("Stream URL is required");
      return;
    }

    setError(null);
    setSaving(true);
    try {
      const trimmedName = name.trim();
      const saved = isEdit
        ? await updateStream(stream.id, {
            name: trimmedName || null,
            url: trimmedUrl,
            quality,
            pipeline,
          })
        : await createStream({
            name: trimmedName || null,
            url: trimmedUrl,
            quality,
            pipeline,
            start: startImmediately,
          });
      onSaved?.(saved);
      onClose();
    } catch (err) {
      setError(getErrorMessage(err, "Failed to save favorite"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={isEdit ? "Edit Favorite" : "Add Favorite"}
      size="lg"
      centered
      transitionProps={{ duration: 0 }}
    >
      <form onSubmit={handleSubmit}>
        <Stack gap="md">
          <Group align="flex-end" gap="sm" wrap="nowrap">
            <TextInput
              label="Stream URL"
              placeholder="https://twitch.tv/channel"
              value={url}
              onChange={(event) => {
                setUrl(event.currentTarget.value);
                if (probedMetadata) {
                  setProbedMetadata(null);
                }
              }}
              required
              size="md"
              style={{ flex: 1 }}
              disabled={saving}
            />
            <Button
              type="button"
              variant="light"
              size="md"
              leftSection={<Search size={16} />}
              loading={probing}
              disabled={saving}
              onClick={handleProbe}
            >
              Probe
            </Button>
          </Group>

          {probedMetadata && (
            <Group gap="xs">
              <Badge variant="light" color="blue">
                {probedMetadata.plugin}
              </Badge>
              {probedMetadata.author && <Badge variant="outline">{probedMetadata.author}</Badge>}
              {probedMetadata.category && (
                <Badge variant="outline" color="gray">
                  {probedMetadata.category}
                </Badge>
              )}
              {probedMetadata.title && (
                <Text size="sm" c="dimmed" lineClamp={1}>
                  {probedMetadata.title}
                </Text>
              )}
            </Group>
          )}

          <TextInput
            label="Name"
            placeholder="Auto-detected if left blank"
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
            size="md"
            disabled={saving}
          />

          <Group grow>
            <Select
              label="Quality"
              data={qualityOptions}
              value={quality}
              onChange={(value) => setQuality(value ?? "best")}
              allowDeselect={false}
              comboboxProps={{ transitionProps: { duration: 0 } }}
              size="md"
              disabled={saving}
            />
            <Select
              label="Pipeline"
              data={PIPELINE_OPTIONS}
              value={pipeline}
              onChange={(value) => setPipeline(value ?? "direct_ts")}
              allowDeselect={false}
              comboboxProps={{ transitionProps: { duration: 0 } }}
              size="md"
              disabled={saving}
            />
          </Group>

          {!isEdit && (
            <Checkbox
              label="Start stream immediately"
              checked={startImmediately}
              onChange={(event) => setStartImmediately(event.currentTarget.checked)}
              size="md"
              disabled={saving}
            />
          )}

          {error && (
            <Alert color="red" icon={<AlertCircle size={18} />}>
              {error}
            </Alert>
          )}

          <Group justify="flex-end" mt="xs">
            <Button type="button" variant="subtle" size="md" onClick={onClose} disabled={saving}>
              Cancel
            </Button>
            <Button type="submit" size="md" loading={saving}>
              {isEdit ? "Save Changes" : "Save Favorite"}
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}
