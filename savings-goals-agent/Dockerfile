FROM python:3.13-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

# The code sits one level below /app because audit_log.py resolves its paths from the repo
# root (the parent of this directory): /app/.demo-logs rather than /.demo-logs.
WORKDIR /app/savings-goals-agent

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY server.py a2a_server.py audit_log.py gateway.py projections.py ./

RUN groupadd --system --gid 10001 app \
    && useradd --system --uid 10001 --gid app --no-create-home --home-dir /tmp app \
    && mkdir -p /app/.demo-logs \
    && chown app:app /app/.demo-logs
USER 10001

EXPOSE 8013

# Plain start. For Agent Manager tracing, run under amp-instrument instead
# (the Helm chart does this when savingsAgent.amp.enabled is true):
#   amp-instrument python server.py
CMD ["python", "server.py"]
