package stream

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"sync"
)

// BatchRequest: POST body. ETags (optional) lets a client/edge revalidate:
// matching tiles come back as status 3 with no payload.
type BatchRequest struct {
	Tiles []string          `json:"tiles"`
	ETags map[string]string `json:"etags,omitempty"`
}

const MaxBatch = 2048

// BatchHandler serves POST /api/tiles/batch: frames are written in completion
// order and flushed as they finish, so the client can start decoding at once.
func BatchHandler(src Source, workers int) http.HandlerFunc {
	if workers <= 0 {
		workers = 32
	}
	return func(w http.ResponseWriter, r *http.Request) {
		var req BatchRequest
		if err := json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&req); err != nil {
			http.Error(w, "bad batch body: "+err.Error(), 400)
			return
		}
		if len(req.Tiles) == 0 || len(req.Tiles) > MaxBatch {
			http.Error(w, "1..2048 tiles per batch", 400)
			return
		}
		w.Header().Set("Content-Type", "application/vnd.atlas.frames")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Accel-Buffering", "no")
		w.WriteHeader(200)
		fl, _ := w.(http.Flusher)
		bw := bufio.NewWriterSize(w, 256<<10)
		out := make(chan *Frame, workers)
		jobs := make(chan string)
		ctx := r.Context()
		var wg sync.WaitGroup
		for i := 0; i < workers && i < len(req.Tiles); i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for k := range jobs {
					out <- Resolve(ctx, src, k, req.ETags[k])
				}
			}()
		}
		go func() {
			seen := map[string]bool{}
			for _, k := range req.Tiles {
				if seen[k] {
					continue
				}
				seen[k] = true
				select {
				case jobs <- k:
				case <-ctx.Done():
				}
			}
			close(jobs)
			wg.Wait()
			close(out)
		}()
		for f := range out {
			if err := WriteFrame(bw, f); err != nil {
				for range out {
				}
				return
			}
			// flush when the buffer is reasonably full or nothing else is ready
			if bw.Buffered() > 128<<10 || len(out) == 0 {
				bw.Flush()
				if fl != nil {
					fl.Flush()
				}
			}
		}
		bw.Flush()
		if fl != nil {
			fl.Flush()
		}
	}
}

// ReadAll is a client helper: calls fn for every frame in a batch/stream body.
func ReadAll(body io.Reader, fn func(*Frame)) error {
	br := bufio.NewReaderSize(body, 256<<10)
	for {
		f, err := ReadFrame(br)
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		fn(f)
	}
}

var _ = context.Background
