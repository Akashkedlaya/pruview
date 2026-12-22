# Pruview processing service — internal only (no published port).

# --- Stage 1: rawpy built against a pinned LibRaw development snapshot ------
# Released LibRaw (0.22.x) cannot read the Sony A7 V (ILCE-7M5) RAW files
# saved in its newer compression mode; support arrived in "LibRaw snapshot
# 202611" (new decoder src/decoders/sony_arw6.cpp). rawpy's own sdist bundles
# LibRaw 0.22.2 and compiles every src/*.cpp, so we swap in the snapshot
# source and build the wheel. Both downloads are pinned by SHA-256.
# Sigma Foveon (X3F) support is switched off: it does not compile in this
# snapshot, and Pruview does not accept .x3f uploads anyway.
# Replace with the stock rawpy wheel once a LibRaw release includes A7 V.
FROM python:3.12-slim AS rawpy-build
ARG RAWPY_VERSION=0.28.0
ARG RAWPY_SHA256=3176c865b786dfec4e54251759f98e5a00733035f1f256e8c09909c59b5353d2
ARG LIBRAW_COMMIT=4d9bd21acdf328c23479d71417e74c61def00040
ARG LIBRAW_SHA256=615b43ed5ace1fbd937782eda30c11135aa9e29f7eecf88aee928a0cd01a0a22
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential cmake curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /build
RUN curl -fsSL -o rawpy.tar.gz "https://files.pythonhosted.org/packages/source/r/rawpy/rawpy-${RAWPY_VERSION}.tar.gz" \
 && echo "${RAWPY_SHA256}  rawpy.tar.gz" | sha256sum -c - \
 && curl -fsSL -o libraw.tar.gz "https://github.com/LibRaw/LibRaw/archive/${LIBRAW_COMMIT}.tar.gz" \
 && echo "${LIBRAW_SHA256}  libraw.tar.gz" | sha256sum -c - \
 && tar xzf rawpy.tar.gz && mv "rawpy-${RAWPY_VERSION}" rawpy \
 && rm -rf rawpy/external/LibRaw && mkdir rawpy/external/LibRaw \
 && tar xzf libraw.tar.gz -C rawpy/external/LibRaw --strip-components=1 \
 && grep -q -- '-DENABLE_X3FTOOLS=ON' rawpy/setup.py \
 && sed -i 's/-DENABLE_X3FTOOLS=ON/-DENABLE_X3FTOOLS=OFF/' rawpy/setup.py \
 && pip wheel --no-deps -w /wheels ./rawpy

# --- Stage 2: runtime -------------------------------------------------------
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

# exiftool reads camera metadata for every target RAW format.
# libgomp1: OpenMP runtime used by the LibRaw build from stage 1.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libimage-exiftool-perl libgomp1 \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /srv
COPY --from=rawpy-build /wheels /tmp/wheels
COPY requirements.txt .
RUN pip install /tmp/wheels/rawpy-*.whl && pip install -r requirements.txt && rm -rf /tmp/wheels

# Non-root runtime user. /work holds per-job temporary files (mounted as a
# volume in compose so the root filesystem can be read-only).
RUN useradd --system --uid 10001 --home /srv --shell /usr/sbin/nologin processor \
 && mkdir -p /work && chown processor /work
ENV PROCESSOR_TMP_DIR=/work
COPY app ./app
USER processor

EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/healthz', timeout=4).status == 200 else 1)"

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1", "--no-server-header"]
