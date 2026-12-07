FROM ghcr.io/osgeo/gdal:ubuntu-small-3.13.3
ENV PYTHONUNBUFFERED=1 SW_DATA=/data
# ecCodes' grib_set repacks ECMWF's CCSDS-compressed GRIB2 (template 5.42), which this GDAL can't read
RUN apt-get update && apt-get install -y --no-install-recommends libeccodes-tools \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY slopewind ./slopewind
RUN python3 -m slopewind selftest
VOLUME /data
CMD ["python3", "-m", "slopewind", "loop"]
