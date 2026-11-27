package stream

import (
	"bytes"
	"compress/gzip"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestFrameRoundTrip(t *testing.T) {
	var buf bytes.Buffer
	in := []*Frame{
		{Type: TypeTile, Key: "v/osm/14/1/2", Status: StatusOK, ETag: ETag([]byte("abc")), Data: []byte("abc")},
		{Type: TypeTile, Key: "t/radar@202610250300/5/8/12", Status: StatusNotFound},
	}
	for _, f := range in {
		if err := WriteFrame(&buf, f); err != nil {
			t.Fatal(err)
		}
	}
	var out []*Frame
	if err := ReadAll(&buf, func(f *Frame) { out = append(out, f) }); err != nil {
		t.Fatal(err)
	}
	if len(out) != 2 || out[0].Key != in[0].Key || string(out[0].Data) != "abc" || out[1].Status != StatusNotFound {
		t.Fatalf("round trip mismatch: %+v", out)
	}
	if _, err := ParseKey("t/radar@202610250300/5/8/12"); err != nil {
		t.Fatal(err)
	}
	if _, err := ParseKey("t/x/3/8/1"); err == nil {
		t.Fatal("out-of-range tile accepted")
	}
}

func TestAcceptsEncoding(t *testing.T) {
	if !AcceptsEncoding("gzip, deflate, br, zstd", "br") || AcceptsEncoding("gzip;q=1, br;q=0", "br") || AcceptsEncoding("gzip", "br") {
		t.Fatal("AcceptsEncoding")
	}
}

// ATLAS_SAMPLES=/tmp/samp go test -run TestEncodingNumbers -v ./internal/stream
// Prints gzip vs brotli size and decode time for real vector tiles.
func TestEncodingNumbers(t *testing.T) {
	dir := os.Getenv("ATLAS_SAMPLES")
	if dir == "" {
		t.Skip("set ATLAS_SAMPLES")
	}
	files, _ := filepath.Glob(filepath.Join(dir, "*.mvt"))
	var raw, gz, br int
	var tg, tb, tbe time.Duration
	for _, f := range files {
		b, _ := os.ReadFile(f)
		raw += len(b)
		var g bytes.Buffer
		w, _ := gzip.NewWriterLevel(&g, 6)
		w.Write(b)
		w.Close()
		gz += g.Len()
		t0 := time.Now()
		bb := Brotli(b, 11)
		tbe += time.Since(t0)
		br += len(bb)
		t0 = time.Now()
		for i := 0; i < 20; i++ {
			Gunzip(g.Bytes())
		}
		tg += time.Since(t0) / 20
		t0 = time.Now()
		for i := 0; i < 20; i++ {
			Unbrotli(bb)
		}
		tb += time.Since(t0) / 20
	}
	n := len(files)
	t.Logf("%d vector tiles: raw %d KB, gzip-6 %d KB, brotli-11 %d KB (%.1f%% smaller than gzip)", n, raw/1024, gz/1024, br/1024, 100*(1-float64(br)/float64(gz)))
	t.Logf("per tile: gunzip %v, unbrotli %v, brotli-11 encode %v", tg/time.Duration(n), tb/time.Duration(n), tbe/time.Duration(n))
}
