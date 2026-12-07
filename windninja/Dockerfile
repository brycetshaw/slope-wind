# WindNinja CLI (US Forest Service fire lab), mass-consistent solver only: no GUI, no OpenFOAM.
# Computes terrain speed-up tables at every pin and station (worker.py; see PLAN-v2.md).
FROM ubuntu:24.04 AS build
ARG WN_REF=4.0.0
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential cmake git ca-certificates pkg-config \
      libgdal-dev libnetcdf-dev libboost-program-options-dev libboost-date-time-dev \
      libboost-test-dev libcurl4-gnutls-dev libshp-dev libfontconfig1-dev \
    && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 --branch ${WN_REF} https://github.com/firelab/windninja.git /src
WORKDIR /src/build
# NOMADS/LCP support must stay on: turning them off leaves libninja with undefined references.
RUN cmake .. -DNINJA_GUI=OFF -DNINJAFOAM=OFF -DSUPRESS_WARNINGS=ON -DPHONE_HOME_QUERIES=OFF -DCMAKE_BUILD_TYPE=Release \
    && make -j"$(nproc)" && make install

FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      gdal-bin libgdal34t64 libnetcdf19t64 libboost-program-options1.83.0 libboost-date-time1.83.0 \
      libcurl3t64-gnutls libshp4 libgomp1 python3 python3-gdal python3-numpy ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /usr/local /usr/local
COPY --from=build /src/data /usr/local/share/windninja
ENV WINDNINJA_DATA=/usr/local/share/windninja
RUN ldconfig && WindNinja_cli --help | head -3
WORKDIR /app
COPY spike.py worker.py ./
ENV PYTHONUNBUFFERED=1 SW_DATA=/data WN_OUT=/out
CMD ["python3", "worker.py"]
