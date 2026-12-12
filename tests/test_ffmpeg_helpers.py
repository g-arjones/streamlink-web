import io
import subprocess
import sys
import threading
from pathlib import Path

from streamlink_web.models import StreamMetadata
from streamlink_web.pipelines._ffmpeg import (
    drain_stderr,
    feed_opened_to_stdin,
    resolve_ffmpeg_binary,
    terminate_and_reap_process,
)
from streamlink_web.streamlink_client import OpenedStream


class _ChunkedReader(io.RawIOBase):
    def __init__(self, chunks: list[bytes]) -> None:
        self._chunks = list(chunks)
        self.closed_flag = False

    def read(self, size: int = -1) -> bytes:
        if not self._chunks:
            return b""
        return self._chunks.pop(0)

    def close(self) -> None:
        self.closed_flag = True
        super().close()


def _make_ts_packet(payload_byte: int) -> bytes:
    return bytes([0x47]) + bytes([payload_byte]) * 187


def test_resolve_ffmpeg_binary_explicit_and_missing(monkeypatch, tmp_path: Path) -> None:
    explicit_bin = tmp_path / "ffmpeg-custom"
    explicit_bin.write_text("#!/bin/sh\n", encoding="utf-8")

    assert resolve_ffmpeg_binary(str(explicit_bin)) == str(explicit_bin)

    monkeypatch.setattr("streamlink_web.pipelines._ffmpeg.shutil.which", lambda name: None)
    assert resolve_ffmpeg_binary(None) is None
    assert resolve_ffmpeg_binary(str(tmp_path / "missing-ffmpeg")) is None

    monkeypatch.setattr(
        "streamlink_web.pipelines._ffmpeg.shutil.which",
        lambda name: f"/usr/bin/{name}",
    )
    assert resolve_ffmpeg_binary(None) == "/usr/bin/ffmpeg"


def test_feed_opened_to_stdin_aligns_packets_and_closes_opened() -> None:
    pkt1 = _make_ts_packet(1)
    pkt2 = _make_ts_packet(2)
    pkt3 = _make_ts_packet(3)
    stream_bytes = b"NOISE_PREFIX" + pkt1 + pkt2 + pkt3
    split_chunks = [stream_bytes[:30], stream_bytes[30:220], stream_bytes[220:]]

    reader = _ChunkedReader(split_chunks)
    opened = OpenedStream(
        fd=reader,  # type: ignore[arg-type]
        metadata=StreamMetadata(plugin="test"),
        resolved_quality="best",
    )

    proc = subprocess.Popen(
        [
            sys.executable,
            "-c",
            (
                "import sys; "
                "sys.stdout.buffer.write(sys.stdin.buffer.read()); "
                "sys.stdout.buffer.flush()"
            ),
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    stop_event = threading.Event()
    try:
        feed_opened_to_stdin(opened, proc, stop_event, chunk_size=256, label="test")

        assert proc.stdin is not None
        assert proc.stdin.closed
        assert reader.closed_flag

        assert proc.stdout is not None
        stdout_data = proc.stdout.read()
        assert proc.wait(timeout=2.0) == 0
        assert stdout_data == pkt1 + pkt2 + pkt3
        assert len(stdout_data) % 188 == 0
        assert stdout_data[0] == 0x47
    finally:
        if proc.stdout is not None:
            proc.stdout.close()
        terminate_and_reap_process(proc, terminate_timeout=0.5, kill_timeout=1.0)


def test_terminate_and_reap_process_reaps_stubborn_process() -> None:
    proc = subprocess.Popen(
        [
            sys.executable,
            "-c",
            (
                "import signal, sys, time; "
                "signal.signal(signal.SIGTERM, signal.SIG_IGN); "
                "sys.stdout.write('ready\\n'); sys.stdout.flush(); "
                "time.sleep(30)"
            ),
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    assert proc.stdout is not None
    assert proc.stdout.readline() == b"ready\n"

    terminate_and_reap_process(proc, terminate_timeout=0.1, kill_timeout=1.0)
    assert proc.poll() is not None


def test_drain_stderr_captures_bounded_tail() -> None:
    proc = subprocess.Popen(
        [
            sys.executable,
            "-c",
            "import sys\nfor i in range(30):\n    sys.stderr.write(f'line-{i}\\n')\n",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    lines = drain_stderr(proc, label="test-ffmpeg", max_lines=10)
    proc.wait(timeout=2.0)

    assert len(lines) == 10
    assert lines == [f"line-{i}" for i in range(20, 30)]


def test_feed_opened_to_stdin_stops_on_stop_event_mid_stream() -> None:
    pkt1 = _make_ts_packet(4)
    pkt2 = _make_ts_packet(5)
    pkt3 = _make_ts_packet(6)
    first_chunk = pkt1 + pkt1  # >=2 packets so MpegTsAligner syncs and emits immediately
    second_read_entered = threading.Event()
    allow_second_read = threading.Event()
    read_calls = 0

    class _GatedReader(io.RawIOBase):
        def __init__(self) -> None:
            self.closed_flag = False

        def read(self, size: int = -1) -> bytes:
            nonlocal read_calls
            read_calls += 1
            if read_calls == 1:
                return first_chunk
            if read_calls == 2:
                second_read_entered.set()
                allow_second_read.wait(timeout=2.0)
                return pkt2
            return pkt3

        def close(self) -> None:
            self.closed_flag = True
            super().close()

    reader = _GatedReader()
    opened = OpenedStream(
        fd=reader,  # type: ignore[arg-type]
        metadata=StreamMetadata(plugin="test"),
        resolved_quality="best",
    )
    proc = subprocess.Popen(
        [
            sys.executable,
            "-c",
            (
                "import sys; "
                "sys.stdout.buffer.write(sys.stdin.buffer.read()); "
                "sys.stdout.buffer.flush()"
            ),
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )

    stop_event = threading.Event()
    feeder = threading.Thread(
        target=feed_opened_to_stdin,
        args=(opened, proc, stop_event),
        kwargs={"chunk_size": 512, "label": "test"},
    )
    feeder.start()

    try:
        assert second_read_entered.wait(timeout=2.0)
        stop_event.set()
        allow_second_read.set()
        feeder.join(timeout=2.0)
        assert not feeder.is_alive()

        assert proc.stdin is not None
        assert proc.stdin.closed
        assert reader.closed_flag
        assert read_calls == 2

        assert proc.stdout is not None
        stdout_data = proc.stdout.read()
        assert proc.wait(timeout=2.0) == 0
        assert stdout_data == first_chunk
    finally:
        stop_event.set()
        allow_second_read.set()
        if proc.stdout is not None:
            proc.stdout.close()
        terminate_and_reap_process(proc, terminate_timeout=0.5, kill_timeout=1.0)


def test_feed_opened_to_stdin_stops_cleanly_on_broken_pipe() -> None:
    pkt1 = _make_ts_packet(7)
    pkt2 = _make_ts_packet(8)
    first_chunk = pkt1 + pkt1  # >=2 packets so MpegTsAligner syncs and writes on first read
    stdin_closed_by_child = threading.Event()
    read_calls = 0

    class _PipeBreakReader(io.RawIOBase):
        def __init__(self) -> None:
            self.closed_flag = False

        def read(self, size: int = -1) -> bytes:
            nonlocal read_calls
            read_calls += 1
            if read_calls == 1:
                return first_chunk
            if read_calls == 2:
                stdin_closed_by_child.wait(timeout=2.0)
                return pkt2
            return b""

        def close(self) -> None:
            self.closed_flag = True
            super().close()

    reader = _PipeBreakReader()
    opened = OpenedStream(
        fd=reader,  # type: ignore[arg-type]
        metadata=StreamMetadata(plugin="test"),
        resolved_quality="best",
    )
    proc = subprocess.Popen(
        [
            sys.executable,
            "-c",
            (
                "import os, sys, time; "
                "sys.stdin.buffer.read(188); "
                "os.close(0); "
                "sys.stdout.buffer.write(b'closed\\n'); "
                "sys.stdout.buffer.flush(); "
                "time.sleep(10)"
            ),
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )

    stop_event = threading.Event()
    errors: list[BaseException] = []

    def _run_feeder() -> None:
        try:
            feed_opened_to_stdin(opened, proc, stop_event, chunk_size=512, label="test")
        except BaseException as exc:  # pragma: no cover - test failure guard
            errors.append(exc)

    feeder = threading.Thread(target=_run_feeder)
    feeder.start()

    try:
        assert proc.stdout is not None
        assert proc.stdout.readline() == b"closed\n"
        assert proc.poll() is None  # Child is still alive; write hits BrokenPipeError
        stdin_closed_by_child.set()

        feeder.join(timeout=2.0)
        assert not feeder.is_alive()
        assert errors == []
        assert read_calls == 2
        assert proc.stdin is not None
        assert proc.stdin.closed
        assert reader.closed_flag
    finally:
        stdin_closed_by_child.set()
        terminate_and_reap_process(proc, terminate_timeout=0.5, kill_timeout=1.0)
