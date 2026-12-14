"""Real-time synthetic HTTP/1.0 transport confined to IPv4 loopback."""

import errno
import json
import select
import socket
import threading
import time
from collections import deque
from contextlib import contextmanager
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlencode, urlsplit

from .collector import Cancelled, ResponseError
from .ownership import designated_collector
from .reports import SECOND, cursor_ticks, datetime_ticks, read_json

LOOPBACK = "127.0.0.1"
MAX_JSON = 2 * 1024 * 1024
MAX_HEADERS = 8192
CONNECT_TIMEOUT = 2 * SECOND
POLL_SECONDS = 0.025


class RealClock:
    def __init__(self):
        self.cancel = threading.Event()
        self.started = time.monotonic_ns()
        self.epoch = datetime_ticks(datetime.now(timezone.utc))

    @property
    def now(self):
        return self.epoch + (time.monotonic_ns() - self.started) // 100

    def check(self):
        if self.cancel.is_set():
            raise Cancelled

    def advance(self, ticks):
        until = self.now + ticks
        while True:
            self.check()
            remaining = until - self.now
            if remaining <= 0:
                return
            # A Windows event wait can round down and return before the monotonic deadline.
            self.cancel.wait(max(0.001, remaining / SECOND))


class SocketReader:
    def __init__(self, sock, clock):
        self.sock = sock
        self.clock = clock
        self.buffer = b""

    def wait(self, until, *, writable=False):
        while True:
            self.clock.check()
            remaining = (until - self.clock.now) / SECOND
            if remaining <= 0:
                raise TimeoutError("Synthetic HTTP I/O deadline")
            readers = [] if writable else [self.sock]
            writers = [self.sock] if writable else []
            ready = select.select(readers, writers, [self.sock], min(remaining, POLL_SECONDS))
            if any(ready):
                self.clock.check()
                return

    def receive(self, until):
        self.wait(until)
        return self.sock.recv(4096)

    def read(self, timeout):
        self.clock.check()
        if self.buffer:
            chunk, self.buffer = self.buffer, b""
            return chunk
        return self.receive(self.clock.now + timeout)

    def headers(self, until):
        while b"\r\n\r\n" not in self.buffer:
            chunk = self.receive(until)
            if not chunk or len(self.buffer) >= MAX_HEADERS:
                raise OSError("Incomplete or oversized synthetic HTTP headers")
            self.buffer += chunk
        head, self.buffer = self.buffer.split(b"\r\n\r\n", 1)
        if len(head) > MAX_HEADERS:
            raise OSError("Oversized synthetic HTTP headers")
        try:
            status, *fields = head.decode("ascii").split("\r\n")
            protocol, code, _ = status.split(" ", 2)
            fields = dict(
                (key.lower(), value.strip())
                for key, value in (line.split(":", 1) for line in fields)
            )
            if protocol != "HTTP/1.0" or "transfer-encoding" in fields:
                raise ValueError
            return int(code), fields
        except (ValueError, UnicodeError) as exc:
            raise OSError("Invalid synthetic HTTP response") from exc


class LoopbackProvider:
    """Connect only to a numeric local port, with no DNS, proxy or redirect support."""

    def __init__(self, port, clock):
        if type(port) is not int or not 1 <= port <= 65535:
            raise ValueError("Expected a loopback fixture port number")
        self.port = port
        self.clock = clock
        self._owner = None
        self._active = False

    @contextmanager
    def session(self):
        with designated_collector():
            self._owner = threading.get_ident()
            try:
                yield self
            finally:
                self._owner = None

    @contextmanager
    def _request(self, path, timeout, *, cursor=None):
        if self._owner != threading.get_ident() or self._active:
            raise RuntimeError("Synthetic HTTP requires one designated acquisition session")
        self._active = True
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
                sock.setblocking(False)
                reader = SocketReader(sock, self.clock)
                until = self.clock.now + min(timeout, CONNECT_TIMEOUT)
                self.clock.check()
                error = sock.connect_ex((LOOPBACK, self.port))
                if error not in (
                    0,
                    errno.EINPROGRESS,
                    errno.EWOULDBLOCK,
                    errno.WSAEWOULDBLOCK if hasattr(errno, "WSAEWOULDBLOCK") else errno.EWOULDBLOCK,
                ):
                    raise OSError(error, "Synthetic HTTP connection failed")
                reader.wait(until, writable=True)
                error = sock.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
                if error:
                    raise OSError(error, "Synthetic HTTP connection failed")
                request = f"GET {path} HTTP/1.0\r\nHost: {LOOPBACK}\r\n"
                if cursor is not None:
                    cursor_ticks(cursor)
                    request += f"Accept: text/event-stream\r\nLast-Event-ID: {cursor}\r\n"
                request = memoryview((request + "\r\n").encode("ascii"))
                while request:
                    reader.wait(until, writable=True)
                    request = request[sock.send(request) :]
                status, headers = reader.headers(until)
                if status != 200:
                    raise ResponseError(
                        status,
                        retry_after=headers.get("retry-after"),
                        invalid_cursor=headers.get("x-synthetic-invalid-cursor") == "1",
                    )
                yield reader, headers, until
        finally:
            self._active = False

    def _json(self, path):
        with self._request(path, CONNECT_TIMEOUT) as (reader, headers, until):
            length = headers.get("content-length", "")
            if not length.isdecimal() or len(length) > 8 or not 0 < int(length) <= MAX_JSON:
                raise ValueError("Invalid synthetic JSON response length")
            body = bytearray(reader.buffer)
            while len(body) < int(length):
                chunk = reader.receive(until)
                if not chunk:
                    raise OSError("Interrupted synthetic JSON response")
                body.extend(chunk)
            if len(body) != int(length):
                raise OSError("Unexpected synthetic JSON trailing bytes")
            try:
                return read_json(body)
            except RecursionError as exc:
                raise ValueError("Synthetic JSON nesting exceeds limit") from exc

    def snapshot(self):
        return self._json("/all")

    def stations(self):
        return self._json("/stations")

    @contextmanager
    def connect(self, cursor, airports, *, timeout=CONNECT_TIMEOUT):
        query = urlencode({"airports": ",".join(sorted(airports))})
        with self._request(f"/stream?{query}", timeout, cursor=cursor) as (reader, headers, _):
            if headers.get("content-type") != "text/event-stream" or "content-length" in headers:
                raise ResponseError(415)
            yield reader


class Fixture:
    """Script real socket responses. Packet delays are seconds and None interrupts TCP."""

    def __init__(self, *, snapshot, stations=()):
        self.snapshot = snapshot
        self.stations = stations
        self.streams = deque()
        self.calls = []
        self.stopping = threading.Event()

    def __enter__(self):
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_GET(self):
                target = urlsplit(self.path)
                with fixture.lock:
                    fixture.calls.append(
                        (target.path, parse_qs(target.query), self.headers.get("Last-Event-ID"))
                    )
                    packets = (
                        fixture.streams.popleft()
                        if target.path == "/stream" and fixture.streams
                        else ()
                    )
                try:
                    if target.path == "/stream":
                        self.stream(packets)
                    elif target.path in ("/all", "/stations"):
                        body = json.dumps(
                            fixture.snapshot if target.path == "/all" else fixture.stations
                        ).encode()
                        self.send_response(200)
                        self.send_header("Content-Length", str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)
                    else:
                        self.send_error(404)
                except OSError:
                    pass  # Cancelling or timing out the client closes its socket.

            def stream(self, packets):
                if isinstance(packets, ResponseError):
                    self.send_response(packets.status)
                    if packets.retry_after is not None:
                        self.send_header("Retry-After", packets.retry_after)
                    if packets.invalid_cursor:
                        self.send_header("X-Synthetic-Invalid-Cursor", "1")
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                for delay, packet in packets:
                    if fixture.stopping.wait(delay):
                        break
                    if packet is None:
                        self.connection.shutdown(socket.SHUT_RDWR)
                        break
                    self.wfile.write(packet() if callable(packet) else packet)

        self.lock = threading.Lock()
        self.server = ThreadingHTTPServer((LOOPBACK, 0), Handler)
        self.port = self.server.server_port
        self.thread = threading.Thread(
            target=self.server.serve_forever, kwargs={"poll_interval": 0.05}
        )
        self.thread.start()
        return self

    def __exit__(self, *_exc):
        self.stopping.set()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
