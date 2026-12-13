"""Align Streamlink input for FFmpeg."""


class MpegTsAligner:
    """Frame arbitrary byte chunks onto 188-byte MPEG-TS ``0x47`` packet boundaries."""

    PACKET_SIZE = 188
    SYNC_BYTE = 0x47

    def __init__(self) -> None:
        self._buf = bytearray()
        self._synced = False

    def reset(self) -> None:
        """Discard any buffered bytes and return to the unsynced search state."""
        self._buf.clear()
        self._synced = False

    def _find_sync_index(self) -> int | None:
        """Find the first index where ``0x47`` repeats at stride 188."""
        limit = len(self._buf) - self.PACKET_SIZE
        if limit <= 0:
            return None
        buf = self._buf
        idx = 0
        while idx < limit:
            pos = buf.find(self.SYNC_BYTE, idx, limit)
            if pos == -1:
                return None
            if buf[pos + self.PACKET_SIZE] == self.SYNC_BYTE:
                return pos
            idx = pos + 1
        return None

    def _trim_unsynced_tail(self) -> None:
        """Bound unsynced buffer size while retaining any candidate tail sync byte."""
        if len(self._buf) > self.PACKET_SIZE:
            del self._buf[: -self.PACKET_SIZE]
        first_sync = self._buf.find(self.SYNC_BYTE)
        if first_sync == -1:
            self._buf.clear()
        elif first_sync > 0:
            del self._buf[:first_sync]

    def feed(self, data: bytes) -> bytes:
        """Append ``data`` and return complete aligned 188-byte packet multiples."""
        if data:
            self._buf.extend(data)
        if not self._buf:
            return b""

        out = bytearray()
        while self._buf:
            if not self._synced:
                sync_idx = self._find_sync_index()
                if sync_idx is None:
                    self._trim_unsynced_tail()
                    break
                if sync_idx > 0:
                    del self._buf[:sync_idx]
                self._synced = True

            if self._buf[0] != self.SYNC_BYTE:
                self._synced = False
                continue

            if len(self._buf) < self.PACKET_SIZE:
                break

            consumed = 0
            while (
                consumed + self.PACKET_SIZE <= len(self._buf)
                and self._buf[consumed] == self.SYNC_BYTE
            ):
                consumed += self.PACKET_SIZE

            if consumed > 0:
                out.extend(self._buf[:consumed])
                del self._buf[:consumed]

            if self._buf and self._buf[0] != self.SYNC_BYTE:
                self._synced = False
            else:
                break

        return bytes(out)
