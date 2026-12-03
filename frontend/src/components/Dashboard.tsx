import {
  Alert,
  Badge,
  Button,
  Card,
  Container,
  Group,
  SimpleGrid,
  Stack,
  Text,
  Title,
} from "@mantine/core";
import { AlertCircle, BookmarkPlus, Plus, RotateCw, Square, Tv, Users, Wifi } from "lucide-react";
import { useState } from "react";
import { startStream, stopStream, updateStream } from "../api/client";
import type { StreamView } from "../api/types";
import { FavoriteModal } from "./FavoriteModal";
import { QuickPlayBar } from "./QuickPlayBar";
import { StreamCard } from "./StreamCard";
import { STATE_COLOR_MAP, getErrorMessage } from "./streamHelpers";

export interface DashboardProps {
  streams: StreamView[];
  connected: boolean;
  lanUrls: string[];
  onWatch: (streamId: string) => void;
}

export function Dashboard({ streams, connected, lanUrls, onWatch }: DashboardProps) {
  const [modalOpen, setModalOpen] = useState(false);
  const [editingStream, setEditingStream] = useState<StreamView | null>(null);
  const [quickPlayBusyId, setQuickPlayBusyId] = useState<string | null>(null);
  const [quickPlayError, setQuickPlayError] = useState<string | null>(null);

  const favorites = streams.filter((stream) => stream.is_favorite);
  const quickPlayStreams = streams.filter((stream) => !stream.is_favorite);

  function openAddModal() {
    setEditingStream(null);
    setModalOpen(true);
  }

  function openEditModal(stream: StreamView) {
    setEditingStream(stream);
    setModalOpen(true);
  }

  function closeModal() {
    setModalOpen(false);
    setEditingStream(null);
  }

  async function runQuickPlayAction(
    streamId: string,
    fallbackError: string,
    task: () => Promise<unknown>,
  ) {
    setQuickPlayError(null);
    setQuickPlayBusyId(streamId);
    try {
      await task();
    } catch (err) {
      setQuickPlayError(getErrorMessage(err, fallbackError));
    } finally {
      setQuickPlayBusyId(null);
    }
  }

  return (
    <Container size="xl" pt={28} pb="xl" pl="md" pr="md">
      <Stack gap="xl">
        <Group justify="space-between" align="center" wrap="wrap" gap="md">
          <Group gap="md" wrap="wrap" align="center">
            <Title order={1} size="h2">
              streamlink-web
            </Title>
            <Badge size="lg" variant="dot" color={connected ? "green" : "red"}>
              {connected ? "Connected" : "Reconnecting"}
            </Badge>
            {lanUrls.map((lanUrl) => (
              <Badge
                key={lanUrl}
                size="lg"
                variant="light"
                color="teal"
                leftSection={<Wifi size={14} />}
              >
                {lanUrl}
              </Badge>
            ))}
          </Group>

          <Button size="lg" leftSection={<Plus size={20} />} onClick={openAddModal}>
            Add Favorite
          </Button>
        </Group>

        <QuickPlayBar onWatch={onWatch} />

        <Stack gap="md">
          <Group justify="space-between" align="center">
            <Group gap="sm">
              <Title order={2} size="h3">
                Favorites
              </Title>
              <Badge variant="light" color="gray" size="lg">
                {favorites.length}
              </Badge>
            </Group>
          </Group>

          {favorites.length === 0 ? (
            <Card withBorder padding="xl" radius="md">
              <Text c="dimmed" ta="center" size="md">
                No favorites yet. Click Add Favorite or start watching with Quick Play above.
              </Text>
            </Card>
          ) : (
            <SimpleGrid cols={{ base: 1, sm: 2, lg: 3 }} spacing="lg">
              {favorites.map((stream) => (
                <StreamCard
                  key={stream.id}
                  stream={stream}
                  onWatch={onWatch}
                  onEdit={openEditModal}
                />
              ))}
            </SimpleGrid>
          )}
        </Stack>

        {quickPlayStreams.length > 0 && (
          <Stack gap="md">
            <Group gap="sm">
              <Title order={2} size="h3">
                Active Quick Play
              </Title>
              <Badge variant="light" color="blue" size="lg">
                {quickPlayStreams.length}
              </Badge>
            </Group>

            {quickPlayError && (
              <Alert
                color="red"
                icon={<AlertCircle size={18} />}
                withCloseButton
                onClose={() => setQuickPlayError(null)}
              >
                {quickPlayError}
              </Alert>
            )}

            <Stack gap="sm">
              {quickPlayStreams.map((stream) => {
                const isBusy = quickPlayBusyId === stream.id;
                return (
                  <Card key={stream.id} withBorder padding="md" radius="md">
                    <Group justify="space-between" align="center" wrap="wrap" gap="md">
                      <Stack gap={4} style={{ flex: 1, minWidth: 220 }}>
                        <Group gap="xs" wrap="wrap">
                          <Text fw={700} size="md">
                            {stream.name}
                          </Text>
                          <Badge
                            color={STATE_COLOR_MAP[stream.runtime_state]}
                            variant="light"
                            size="md"
                          >
                            {stream.runtime_state}
                          </Badge>
                          <Badge variant="outline" color="gray" size="md">
                            {stream.quality}
                          </Badge>
                          <Badge
                            variant="outline"
                            color="gray"
                            leftSection={<Users size={12} />}
                            size="md"
                          >
                            {stream.viewer_count} watching
                          </Badge>
                        </Group>
                        <Text size="sm" c="dimmed" lineClamp={1}>
                          {stream.url}
                        </Text>
                        {stream.error_message && (
                          <Alert color="red" icon={<AlertCircle size={16} />} p="xs">
                            {stream.error_message}
                          </Alert>
                        )}
                      </Stack>

                      <Group gap="sm" wrap="wrap">
                        {stream.runtime_state === "error" ? (
                          <Button
                            size="md"
                            color="green"
                            leftSection={<RotateCw size={18} />}
                            loading={isBusy}
                            onClick={() =>
                              void runQuickPlayAction(
                                stream.id,
                                "Failed to restart quick-play stream",
                                () => startStream(stream.id),
                              )
                            }
                          >
                            Restart
                          </Button>
                        ) : (
                          <Button
                            size="md"
                            leftSection={<Tv size={18} />}
                            onClick={() => onWatch(stream.id)}
                          >
                            Watch
                          </Button>
                        )}
                        <Button
                          size="md"
                          color="red"
                          variant="light"
                          leftSection={<Square size={16} />}
                          loading={isBusy}
                          onClick={() =>
                            void runQuickPlayAction(
                              stream.id,
                              "Failed to stop quick-play stream",
                              () => stopStream(stream.id),
                            )
                          }
                        >
                          Stop
                        </Button>
                        <Button
                          size="md"
                          variant="light"
                          leftSection={<BookmarkPlus size={16} />}
                          loading={isBusy}
                          onClick={() =>
                            void runQuickPlayAction(
                              stream.id,
                              "Failed to promote stream to favorite",
                              () => updateStream(stream.id, { is_favorite: true }),
                            )
                          }
                        >
                          Save as Favorite
                        </Button>
                      </Group>
                    </Group>
                  </Card>
                );
              })}
            </Stack>
          </Stack>
        )}
      </Stack>

      <FavoriteModal opened={modalOpen} onClose={closeModal} stream={editingStream} />
    </Container>
  );
}
