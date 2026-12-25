"""The backend's HTTP API, which is the only way these pipelines touch the platform.

The backend holds an exclusive lock on the DuckDB file and owns every write to Postgres.
"""

import time
from collections.abc import Callable
from typing import Any

import httpx

ATTEMPTS = 4
MAX_WAIT_SECONDS = 60.0


class ApiError(Exception):
    """A request the backend refused, or that never got an answer."""

    def __init__(self, message: str, *, status: int | None = None, retryable: bool = False):
        super().__init__(message)
        self.status = status
        self.retryable = retryable

    @property
    def is_auth_failure(self) -> bool:
        return self.status in (401, 403)


class StpClient:
    """Every call made here can safely be repeated, which is why timeouts are retried too."""

    def __init__(
        self,
        base_url: str,
        api_key: str,
        *,
        timeout: float = 60.0,
        archive_timeout: float = 300.0,
        transport: httpx.BaseTransport | None = None,
        sleep: Callable[[float], None] = time.sleep,
    ):
        if not api_key.strip():
            raise ValueError("STP_API_KEY is empty: set it to the backend's API_KEY")
        self._http = httpx.Client(
            base_url=base_url,
            headers={"X-API-Key": api_key.strip()},
            timeout=httpx.Timeout(timeout, connect=5.0),
            transport=transport,
            # The key and the traffic stay between here and the backend, whatever proxy is set.
            trust_env=False,
        )
        self._archive_timeout = httpx.Timeout(archive_timeout, connect=5.0)
        self._sleep = sleep

    def __enter__(self) -> "StpClient":
        return self

    def __exit__(self, *_: object) -> None:
        self._http.close()

    def daily_symbols(self) -> dict[str, str]:
        """Each symbol with daily bars, and the time of its latest one."""
        rows = self._request("GET", "/api/data/symbols")["symbols"]
        return {row["symbol"]: row["end"] for row in rows if row["bar_size"] == "1d"}

    def fetch_daily_bars(self, symbol: str, start: str, end: str) -> int:
        body = {"symbol": symbol, "period1": start, "period2": end, "interval": "1d"}
        return self._request("POST", "/api/data/fetch", json=body)["storedBars"]

    def quality(self) -> dict[str, Any]:
        return self._request("GET", "/api/data/quality")

    def archive(self, first_day: str, last_day: str) -> list[dict[str, Any]]:
        body = {"from": first_day, "to": last_day}
        return self._request("POST", "/api/ops/archive", json=body, timeout=self._archive_timeout)[
            "files"
        ]

    def _request(self, method: str, path: str, **options: Any) -> dict[str, Any]:
        for attempt in range(1, ATTEMPTS + 1):
            wait = 2.0**attempt
            try:
                response = self._http.request(method, path, **options)
            except httpx.TimeoutException:
                error = ApiError(f"{method} {path} timed out", retryable=True)
            except httpx.TransportError as err:
                error = ApiError(f"{method} {path} failed: {err}", retryable=True)
            else:
                if response.is_success:
                    return _json(response, method, path)
                error = _refusal(response, method, path)
                wait = max(wait, _retry_after(response))
            if not error.retryable or attempt == ATTEMPTS:
                raise error
            self._sleep(min(wait, MAX_WAIT_SECONDS))
        raise AssertionError("unreachable")


def _json(response: httpx.Response, method: str, path: str) -> dict[str, Any]:
    try:
        body = response.json()
    except ValueError:
        body = None
    if not isinstance(body, dict):
        raise ApiError(f"{method} {path} did not answer with JSON; is STP_API_URL the backend?")
    return body


def _refusal(response: httpx.Response, method: str, path: str) -> ApiError:
    status = response.status_code
    try:
        body = response.json()
    except ValueError:
        body = None
    if not isinstance(body, dict):
        body = {}
    kind = body.get("kind")
    message = f"{method} {path} answered {status}: {body.get('error', response.reason_phrase)}"
    if status in (401, 403):
        message += " Check that STP_API_KEY matches the backend's API_KEY."
    # `unavailable` is a backend without Postgres, which waiting does not change.
    retryable = (
        status in (429, 502, 504)
        or (status == 503 and kind != "unavailable")
        or (status == 409 and kind == "already_running")
    )
    return ApiError(message, status=status, retryable=retryable)


def _retry_after(response: httpx.Response) -> float:
    try:
        return float(response.headers.get("Retry-After", 0))
    except ValueError:
        return 0.0
