"""Local static delivery prototype with a revalidated head and immutable generations."""

import asyncio
import hashlib
from functools import lru_cache
from pathlib import Path

from .loopback import LOOPBACK
from .publication import ASSET_NAME, HEAD, MAX_ASSET, MAX_HEAD, read_bounded

HEAD_CACHE = "public, max-age=0, must-revalidate"
ASSET_CACHE = "public, max-age=31536000, immutable"
REQUEST_LIMIT = 8192


class StaticFiles:
    def __init__(self, folder):
        self.folder = Path(folder).resolve(strict=True)
        self.immutable = lru_cache(maxsize=16)(self.read)

    def read(self, name):
        return read_bounded(self.folder / name, MAX_HEAD if name == HEAD else MAX_ASSET)

    def response(self, path, etag):
        name = path[1:]
        if path == f"/{HEAD}":
            cache = HEAD_CACHE
            body = self.read(name)
        elif path.startswith("/") and ASSET_NAME.fullmatch(name):
            cache = ASSET_CACHE
            body = self.immutable(name)
        else:
            raise FileNotFoundError
        tag = (
            '"'
            + (name.split(".")[0] if cache == ASSET_CACHE else hashlib.sha256(body).hexdigest())
            + '"'
        )
        headers = {"Cache-Control": cache, "ETag": tag, "Content-Type": "application/json"}
        if etag == tag:
            return "304 Not Modified", headers, b""
        if cache == ASSET_CACHE:
            headers["Content-Encoding"] = "gzip"
        headers["Content-Length"] = str(len(body))
        return "200 OK", headers, body

    async def handle(self, reader, writer):
        try:
            request = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 3)
            head, *lines = request[:-4].decode("ascii").split("\r\n")
            method, path, protocol = head.split()
            if method not in {"GET", "HEAD"} or protocol not in {"HTTP/1.0", "HTTP/1.1"}:
                raise ValueError
            headers = dict(
                (key.lower(), value.strip())
                for key, value in (line.split(":", 1) for line in lines)
            )
            try:
                code, fields, body = self.response(path, headers.get("if-none-match"))
            except FileNotFoundError:
                code, fields, body = "404 Not Found", {"Cache-Control": "no-store"}, b""
            except (OSError, ValueError):
                code, fields, body = "503 Service Unavailable", {"Cache-Control": "no-store"}, b""
            reply = f"HTTP/1.0 {code}\r\nConnection: close\r\n"
            reply += "".join(f"{key}: {value}\r\n" for key, value in fields.items()) + "\r\n"
            writer.write(reply.encode("ascii"))
            if method == "GET":
                writer.write(body)
            await asyncio.wait_for(writer.drain(), 3)
        except (OSError, ValueError, EOFError, asyncio.LimitOverrunError):
            pass
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except OSError:
                pass

    async def listen(self):
        return await asyncio.start_server(
            self.handle, LOOPBACK, 0, backlog=2048, limit=REQUEST_LIMIT
        )


async def get(port, name, *, etag=None, method="GET"):
    """Synthetic reader client with no arbitrary URL or outbound interface."""
    async with asyncio.timeout(30):
        reader, writer = await asyncio.open_connection(LOOPBACK, port, limit=REQUEST_LIMIT)
        try:
            req = f"{method} /{name} HTTP/1.0\r\nHost: {LOOPBACK}\r\n"
            if etag is not None:
                req += f"If-None-Match: {etag}\r\n"
            writer.write((req + "\r\n").encode("ascii"))
            await writer.drain()
            reply = await reader.readuntil(b"\r\n\r\n")
            status, *fields = reply[:-4].decode("ascii").split("\r\n")
            headers = dict(
                (key.lower(), value.strip())
                for key, value in (field.split(":", 1) for field in fields)
            )
            length = int(headers.get("content-length", "0"))
            if not 0 <= length <= MAX_ASSET:
                raise ValueError("Invalid synthetic static asset size")
            body = await reader.readexactly(length) if method == "GET" else b""
            return int(status.split()[1]), headers, body
        finally:
            writer.close()
            await writer.wait_closed()
