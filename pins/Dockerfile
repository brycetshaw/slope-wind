FROM python:3.13-alpine
RUN adduser -D -u 10001 pins && mkdir /pins && chown pins /pins
WORKDIR /app
COPY server.py test_server.py ./
RUN python3 test_server.py
USER pins
ENV PINS_DB=/pins/pins.db PINS_PORT=8080 PYTHONUNBUFFERED=1
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/api/healthz || exit 1
CMD ["python3", "server.py"]
