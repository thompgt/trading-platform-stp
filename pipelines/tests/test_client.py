import threading

import httpx
import pytest

from stp_pipelines.client import ATTEMPTS, ApiError, StpClient
from tests.conftest import KEY, FakeBackend

QUALITY = "/api/data/quality"
ARCHIVE = "/api/ops/archive"
OK = {"symbols": [], "issues": []}


def answers(*queue):
    """A route that gives each answer once, in order."""
    remaining = iter(queue)
    return lambda _body: next(remaining)


def test_retries_a_passing_failure_and_then_succeeds(backend: FakeBackend, waits):
    backend.routes[f"GET {QUALITY}"] = answers(
        (502, {"error": "provider"}), (504, b"<html>gateway</html>"), (200, OK)
    )
    assert StpClient(backend.url, KEY).quality() == OK
    assert waits == [2, 4]


def test_gives_up_after_a_few_attempts_and_says_why(backend: FakeBackend):
    backend.routes[f"GET {QUALITY}"] = lambda _: (502, {"error": "provider is down"})
    with pytest.raises(ApiError, match="answered 502: provider is down"):
        StpClient(backend.url, KEY).quality()
    assert len(backend.requests) == ATTEMPTS


def test_waits_as_long_as_the_rate_limit_asks_but_not_for_ever(backend: FakeBackend, waits):
    backend.routes[f"GET {QUALITY}"] = answers(
        (429, {"error": "slow down"}, {"Retry-After": "17"}),
        (429, {"error": "slow down"}, {"Retry-After": "86400"}),
        (200, OK),
    )
    StpClient(backend.url, KEY).quality()
    assert waits == [17, 60]


@pytest.mark.parametrize(
    ("status", "body"),
    [
        (400, {"error": "from is after to", "kind": "invalid_request"}),
        (409, {"error": "conflict"}),
        (500, {"error": "Internal server error"}),
        (503, {"error": "The archive needs Postgres", "kind": "unavailable"}),
    ],
)
def test_does_not_repeat_what_waiting_cannot_fix(backend: FakeBackend, status, body):
    backend.routes[f"POST {ARCHIVE}"] = lambda _: (status, body)
    with pytest.raises(ApiError, match=body["error"]) as failure:
        StpClient(backend.url, KEY).archive("2026-12-01", "2026-12-01")
    assert failure.value.status == status
    assert len(backend.requests) == 1


def test_waits_for_an_export_that_is_already_running(backend: FakeBackend):
    backend.routes[f"POST {ARCHIVE}"] = answers(
        (409, {"error": "busy", "kind": "already_running"}), (200, {"files": []})
    )
    assert StpClient(backend.url, KEY).archive("2026-12-01", "2026-12-01") == []


def test_a_wrong_key_fails_at_once_without_repeating_the_key(backend: FakeBackend):
    with pytest.raises(ApiError, match="Check that STP_API_KEY matches") as failure:
        StpClient(backend.url, "a-wrong-key").quality()
    assert failure.value.is_auth_failure
    assert "a-wrong-key" not in str(failure.value)
    assert len(backend.requests) == 1


@pytest.mark.parametrize("key", ["", "  "])
def test_an_empty_key_is_refused_before_any_request(key):
    with pytest.raises(ValueError, match="STP_API_KEY is empty"):
        StpClient("http://127.0.0.1:1", key)


def test_times_out_on_a_backend_that_never_answers(backend: FakeBackend, waits):
    release = threading.Event()

    def hang(_body):
        release.wait(10)
        return 200, OK

    backend.routes[f"GET {QUALITY}"] = hang
    try:
        with pytest.raises(ApiError, match=f"GET {QUALITY} timed out"):
            StpClient(backend.url, KEY, timeout=0.2).quality()
    finally:
        release.set()
    assert len(waits) == ATTEMPTS - 1


def test_reports_a_backend_that_is_not_there(waits):
    def refuse(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused", request=request)

    with pytest.raises(ApiError, match="connection refused"):
        StpClient("http://stp.test", KEY, transport=httpx.MockTransport(refuse)).quality()
    assert len(waits) == ATTEMPTS - 1


def test_refuses_an_answer_that_is_not_the_api(backend: FakeBackend):
    backend.routes[f"GET {QUALITY}"] = lambda _: (200, b"<html>some other site</html>")
    with pytest.raises(ApiError, match="is STP_API_URL the backend"):
        StpClient(backend.url, KEY).quality()
