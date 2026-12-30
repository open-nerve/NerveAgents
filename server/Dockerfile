FROM node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS client
WORKDIR /build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches/ patches/
COPY protocol/ts/package.json protocol/ts/
COPY edge/package.json edge/
COPY web/package.json web/
COPY e2e/package.json e2e/
RUN npm install -g "$(node -p 'require("./package.json").packageManager')" --no-audit --no-fund && \
    pnpm install --frozen-lockfile --filter '@nerveagents/web...' --filter '@nerveagents/edge...'
COPY LICENSE tsconfig.base.json ./
COPY protocol/ protocol/
COPY edge/ edge/
COPY web/ web/
RUN pnpm --filter @nerveagents/web build && \
    (cd web/dist && sha256sum index.html assets/*.js assets/*.css > SHA256SUMS) && \
    pnpm --filter @nerveagents/edge pack:release && \
    node -p 'require("./edge/package.json").version' > /version

FROM golang:1.27-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e AS server
WORKDIR /build
COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server/ ./
COPY --from=client /version /version
COPY --from=client /build/web/dist/SHA256SUMS /web.sha256
RUN web_digest=$(sha256sum /web.sha256) && CGO_ENABLED=0 go build -trimpath \
    -ldflags="-s -w -X main.version=$(cat /version) -X main.webManifestSHA256=${web_digest%% *}" \
    -o /nerveagents-server ./cmd/nerveagents-server

FROM alpine:3.23@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2
WORKDIR /app
COPY --from=server /nerveagents-server ./
COPY --from=client /build/web/dist/ web/
COPY --from=client /build/edge/release/ edge/
COPY deploy/edge/install.sh edge/
COPY LICENSE ./
USER 65532:65532
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=4s --start-period=15s --retries=3 \
    CMD wget -q -T 3 -O /dev/null http://127.0.0.1:8080/healthz || exit 1
ENTRYPOINT ["/app/nerveagents-server"]
