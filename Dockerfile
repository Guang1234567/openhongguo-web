# Stage 1: Build Vue 3 frontend
FROM node:22-alpine AS frontend-builder
WORKDIR /src/frontend
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

# Stage 2: Build Go backend with embedded frontend assets
FROM golang:1.25-alpine AS backend-builder
WORKDIR /src/backend
COPY backend/go.mod backend/go.sum ./
COPY backend/third_party ./third_party
RUN go mod download
COPY backend/ ./
COPY --from=frontend-builder /src/backend/web/dist ./web/dist
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/openhongguo-web .

# Stage 3: Minimal runtime image with ffmpeg for lossless cenc-aes-ctr decryption
FROM alpine:3.21
RUN apk add --no-cache ca-certificates tzdata ffmpeg
ENV TZ=Asia/Shanghai \
    OHG_ADDR=:8080 \
    OHG_DATA_DIR=/data \
    OHG_CACHE_MAX_MB=512

WORKDIR /app
COPY --from=backend-builder /out/openhongguo-web /app/openhongguo-web
RUN mkdir -p /data

EXPOSE 8080
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/api/health || exit 1

ENTRYPOINT ["/app/openhongguo-web"]
