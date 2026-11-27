package main

import (
	"compress/gzip"
	"context"
	"errors"
	"flag"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"openhongguo-web/internal/api"
	"openhongguo-web/internal/media"
	"openhongguo-web/web"
)

func main() {
	addr := flag.String("addr", envOr("OHG_ADDR", ":8080"), "HTTP listen address")
	dataDir := flag.String("data", envOr("OHG_DATA_DIR", "./data"), "Directory for anonymous profile and decrypted media cache")
	signerURL := flag.String("signer-url", os.Getenv("OHG_SIGNER_URL"), "Optional external openhongguo-signer URL")
	signerToken := flag.String("signer-token", os.Getenv("OHG_SIGNER_TOKEN"), "Optional external signer token")
	ffmpegPath := flag.String("ffmpeg", os.Getenv("OHG_FFMPEG_PATH"), "Path to ffmpeg binary (auto-detected if empty)")
	cacheMaxMB := flag.Int64("cache-mb", envInt64("OHG_CACHE_MAX_MB", 512), "Maximum decrypted video cache size in MB")
	flag.Parse()

	logger := log.New(os.Stdout, "[ohg-web] ", log.LstdFlags)

	absData, err := filepath.Abs(*dataDir)
	if err != nil {
		logger.Fatalf("resolve data dir: %v", err)
	}
	if err := os.MkdirAll(absData, 0o755); err != nil {
		logger.Fatalf("create data dir: %v", err)
	}

	mediaSvc, err := media.NewService(media.Config{
		CacheDir:   filepath.Join(absData, "media-cache"),
		MaxCacheMB: *cacheMaxMB,
		FFmpegPath: *ffmpegPath,
		Logger:     logger,
	})
	if err != nil {
		logger.Fatalf("init media service: %v", err)
	}

	apiSrv, err := api.NewServer(api.Config{
		ProfilePath:  filepath.Join(absData, "anonymous.json"),
		SettingsPath: filepath.Join(absData, "settings.json"),
		SignerURL:    *signerURL,
		SignerToken:  *signerToken,
		DeviceResets: int(envInt64("OHG_DEVICE_RESETS", 3)),
		Media:        mediaSvc,
		Logger:       logger,
	})
	if err != nil {
		logger.Fatalf("init api server: %v", err)
	}

	mux := http.NewServeMux()
	apiSrv.RegisterRoutes(mux)
	mux.Handle("/", web.SPAHandler())
	apiSrv.Warmup()

	handler := withMiddleware(mux, logger)

	srv := &http.Server{
		Addr:              *addr,
		Handler:           handler,
		ReadHeaderTimeout: 15 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	go func() {
		logger.Printf("openhongguo-web listening on %s (data=%s, ffmpeg=%v, signer=%s)",
			*addr, absData, mediaSvc.FFmpegAvailable(), signerLabel(*signerURL))
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Fatalf("listen error: %v", err)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	<-stop

	logger.Println("shutting down server...")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(ctx); err != nil {
		logger.Printf("shutdown error: %v", err)
	}
}

func withMiddleware(next http.Handler, logger *log.Logger) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Allow local Vite dev server CORS cleanly
		if origin := r.Header.Get("Origin"); origin != "" {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Range")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		start := time.Now()
		rw := &statusRecorder{ResponseWriter: w, status: http.StatusOK}

		// Compress text/JSON/JS/CSS responses; skip already-compressed media and image streams.
		shouldGzip := strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") &&
			!strings.HasPrefix(r.URL.Path, "/api/stream/") &&
			!strings.HasPrefix(r.URL.Path, "/api/img")
		if shouldGzip {
			gz, err := gzip.NewWriterLevel(w, gzip.BestSpeed)
			if err == nil {
				w.Header().Set("Content-Encoding", "gzip")
				w.Header().Add("Vary", "Accept-Encoding")
				grw := &gzipResponseWriter{ResponseWriter: rw, w: gz}
				next.ServeHTTP(grw, r)
				_ = gz.Close()
			} else {
				next.ServeHTTP(rw, r)
			}
		} else {
			next.ServeHTTP(rw, r)
		}

		if strings.HasPrefix(r.URL.Path, "/api/") && !strings.HasPrefix(r.URL.Path, "/api/img") {
			logger.Printf("%s %s -> %d (%s)", r.Method, r.URL.Path, rw.status, time.Since(start).Round(time.Millisecond))
		}
	})
}

type gzipResponseWriter struct {
	http.ResponseWriter
	w io.Writer
}

func (g *gzipResponseWriter) Write(b []byte) (int, error) {
	g.Header().Del("Content-Length")
	return g.w.Write(b)
}

func (g *gzipResponseWriter) Flush() {
	if fl, ok := g.w.(interface{ Flush() error }); ok {
		_ = fl.Flush()
	}
	if f, ok := g.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (r *statusRecorder) WriteHeader(code int) {
	r.status = code
	r.ResponseWriter.WriteHeader(code)
}

func (r *statusRecorder) Flush() {
	if f, ok := r.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func envInt64(key string, fallback int64) int64 {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			return n
		}
	}
	return fallback
}

func signerLabel(u string) string {
	if strings.TrimSpace(u) == "" {
		return "builtin"
	}
	return u
}
