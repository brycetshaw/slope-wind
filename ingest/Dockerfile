FROM ghcr.io/osgeo/gdal:ubuntu-small-3.13.3
ENV PYTHONUNBUFFERED=1 SW_DATA=/data
WORKDIR /app
COPY slopewind ./slopewind
RUN python3 -m slopewind selftest
VOLUME /data
CMD ["python3", "-m", "slopewind", "loop"]
