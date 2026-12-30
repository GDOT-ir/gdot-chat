# Multi-stage locked-down container for gdot-pir-server (InsPIRe PIR sidecar).
# Non-root UID 65532, read-only rootfs, no shell, Unix socket only.
FROM rust:1-bookworm@sha256:2c873f08f668851095c2df73442a1a3097ba696d5a3ad46b05b52b69cf6b2e19 AS builder
WORKDIR /build
COPY Cargo.toml Cargo.lock* ./
COPY crates ./crates
RUN cargo build --release -p gdot-pir-server && mkdir -p /run/gdot-pir && chown 65532:65532 /run/gdot-pir

FROM gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f
USER 65532:65532
COPY --from=builder /build/target/release/gdot-pir-server /usr/local/bin/gdot-pir-server
COPY --from=builder --chown=65532:65532 /run/gdot-pir /run/gdot-pir
ENV GDOT_PIR_SOCKET=/run/gdot-pir/pir.sock
ENV GDOT_PIR_NUM_SLOTS=2048
ENV GDOT_PIR_REBUILD_INTERVAL_SECS=30
ENTRYPOINT ["/usr/local/bin/gdot-pir-server"]
