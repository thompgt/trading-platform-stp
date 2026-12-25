import json
import threading
from collections.abc import Callable, Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest

from stp_pipelines import client as client_module
from stp_pipelines.assets import StpApi

KEY = "a-test-key-of-some-length"
Answer = tuple[int, Any] | tuple[int, Any, dict[str, str]]


class FakeBackend:
    """A real HTTP server with the backend's routes and its key check."""

    def __init__(self) -> None:
        self.requests: list[tuple[str, str, Any]] = []
        self.routes: dict[str, Callable[[Any], Answer]] = {}
        backend = self

        class Handler(BaseHTTPRequestHandler):
            def answer(self) -> None:
                length = int(self.headers.get("Content-Length", 0))
                body = json.loads(self.rfile.read(length)) if length else None
                backend.requests.append((self.command, self.path, body))
                if self.headers.get("X-API-Key") != KEY:
                    status, payload, headers = 403, {"error": "Invalid API key."}, {}
                else:
                    route = backend.routes[f"{self.command} {self.path}"]
                    status, payload, headers = (*route(body), {})[:3]
                raw = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
                try:
                    self.send_response(status)
                    self.send_header("Content-Length", str(len(raw)))
                    for name, value in headers.items():
                        self.send_header(name, value)
                    self.end_headers()
                    self.wfile.write(raw)
                except ConnectionError:
                    pass  # the client gave up waiting, which the timeout test wants

            do_GET = do_POST = answer

            def log_message(self, *_: Any) -> None:
                pass

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self._server.server_port}"
        threading.Thread(target=self._server.serve_forever, daemon=True).start()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()

    def calls(self, path: str) -> list[Any]:
        """The bodies sent to a path, in order."""
        return [body for _, called, body in self.requests if called == path]


@pytest.fixture
def backend() -> Iterator[FakeBackend]:
    server = FakeBackend()
    yield server
    server.close()


@pytest.fixture
def stp(backend: FakeBackend) -> StpApi:
    return StpApi(url=backend.url, api_key=KEY)


@pytest.fixture(autouse=True)
def waits(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """The seconds a retry would have waited; nothing here really sleeps."""
    waited: list[float] = []
    init = client_module.StpClient.__init__

    def patched(self: Any, *args: Any, **kwargs: Any) -> None:
        init(self, *args, **{"sleep": waited.append, **kwargs})

    monkeypatch.setattr(client_module.StpClient, "__init__", patched)
    return waited
