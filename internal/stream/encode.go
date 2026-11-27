package stream

import (
	"bytes"
	"encoding/json"
	"io"
	"strconv"
	"strings"

	"github.com/andybalholm/brotli"
)

func jsonEncode(w io.Writer, v any) {
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	enc.Encode(v)
}

// Content-encoding helpers for the tile service (callable from internal/tiles).
//
// Use: store a tile once in its best form (e.g. Brotli for vector tiles, made
// with Brotli(raw, 11) at write/promotion time), then per request call
// ForClient(stored, storedEnc, r.Header.Get("Accept-Encoding")) and send the
// returned bytes with Content-Encoding = returned enc ("" = identity).
// Conversion only happens when the client can't take the stored encoding.

// AcceptsEncoding reports whether an Accept-Encoding header allows enc (q>0).
func AcceptsEncoding(acceptEncoding, enc string) bool {
	for _, part := range strings.Split(acceptEncoding, ",") {
		p := strings.TrimSpace(part)
		name, params, _ := strings.Cut(p, ";")
		name = strings.TrimSpace(strings.ToLower(name))
		if name != enc && name != "*" {
			continue
		}
		q := 1.0
		if v, ok := strings.CutPrefix(strings.TrimSpace(params), "q="); ok {
			q, _ = strconv.ParseFloat(v, 64)
		}
		return q > 0
	}
	return false
}

// Brotli compresses (quality 0..11; 11 for precompressed archives, 5 for on-the-fly).
func Brotli(raw []byte, quality int) []byte {
	var buf bytes.Buffer
	w := brotli.NewWriterLevel(&buf, quality)
	w.Write(raw)
	w.Close()
	return buf.Bytes()
}

func Unbrotli(b []byte) ([]byte, error) {
	return io.ReadAll(io.LimitReader(brotli.NewReader(bytes.NewReader(b)), maxFrameData))
}

// Decode returns the identity bytes for data stored with encoding enc ("", "gzip", "br").
func Decode(data []byte, enc string) ([]byte, error) {
	switch enc {
	case "gzip":
		return Gunzip(data)
	case "br":
		return Unbrotli(data)
	}
	return data, nil
}

// ForClient picks the response bytes/encoding for a client: the stored form if
// the client accepts it, else identity (never re-compresses on the fly).
func ForClient(stored []byte, storedEnc, acceptEncoding string) ([]byte, string, error) {
	if storedEnc == "" || AcceptsEncoding(acceptEncoding, storedEnc) {
		return stored, storedEnc, nil
	}
	raw, err := Decode(stored, storedEnc)
	return raw, "", err
}
