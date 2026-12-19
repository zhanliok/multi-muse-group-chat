FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    DATA_DIR=/data

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app ./app

RUN useradd --system --uid 10001 --home /app appuser \
    && mkdir -p /data \
    && chown -R appuser:appuser /data /app
USER appuser
VOLUME ["/data"]
EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/healthz', timeout=3)"

# --timeout-keep-alive: keep idle connections 75s so the UI's
# polling reuses one TLS connection. Phone probe (2026-12-19): the
# first connect cost ~4.1s, retests on the reused connection were
# ~300ms -- connection reuse is the whole game, so keep-alive plus
# no app redirects and a 1-day CORS preflight cache is sufficient;
# no other first-connect optimisation is warranted.
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", \
     "--timeout-keep-alive", "75"]
