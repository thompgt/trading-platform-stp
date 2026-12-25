FROM ghcr.io/astral-sh/uv:0.11.18 AS uv

FROM python:3.12-slim-bookworm AS build
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never
WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev

FROM python:3.12-slim-bookworm
RUN useradd --create-home --uid 1000 dagster && install -d -o dagster /opt/dagster_home
COPY --from=build /app/.venv /app/.venv
COPY pyproject.toml /app/
COPY stp_pipelines /app/stp_pipelines
COPY --chown=dagster dagster_home/dagster.yaml /opt/dagster_home/
ENV PATH=/app/.venv/bin:$PATH PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 DAGSTER_HOME=/opt/dagster_home
WORKDIR /app
USER dagster
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=3 \
  CMD ["python", "-c", "import urllib.request as r; r.urlopen('http://127.0.0.1:3000/server_info', timeout=4)"]
# Web server and scheduler daemon together: one machine and SQLite do not need them apart.
CMD ["dagster", "dev", "-h", "0.0.0.0", "-p", "3000"]
