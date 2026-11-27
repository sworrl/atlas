package stream

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
)

// Source is what the stream needs from the tile service. *tiles.Service
// satisfies it; atlas-edge supplies its own.
type Source interface {
	Raster(ctx context.Context, id string, z, x, y int) ([]byte, string, error)
	Vector(ctx context.Context, id string, z, x, y int) ([]byte, string, error)
}

// FrameSource is optionally implemented by sources with time-addressed
// layers (radar, satellite): keys "t/<layer>@<frame>/z/x/y" use it.
type FrameSource interface {
	RasterFrame(ctx context.Context, id, frame string, z, x, y int) ([]byte, error)
}

// ErrNotFound is reported by sources for empty/missing tiles (any error whose
// text contains "not found" is treated the same way).
var ErrNotFound = errors.New("tile not found")

type Key struct {
	Kind    byte // 't' or 'v'
	Layer   string
	Z, X, Y int
}

func ParseKey(s string) (Key, error) {
	p := strings.Split(s, "/")
	if len(p) != 5 || (p[0] != "t" && p[0] != "v") || p[1] == "" {
		return Key{}, fmt.Errorf("bad tile key %q", s)
	}
	z, e1 := strconv.Atoi(p[2])
	x, e2 := strconv.Atoi(p[3])
	y, e3 := strconv.Atoi(strings.SplitN(p[4], ".", 2)[0])
	if e1 != nil || e2 != nil || e3 != nil || z < 0 || z > 24 || x < 0 || y < 0 || x >= 1<<uint(z) || y >= 1<<uint(z) {
		return Key{}, fmt.Errorf("bad tile key %q", s)
	}
	return Key{p[0][0], p[1], z, x, y}, nil
}

func (k Key) String() string {
	return fmt.Sprintf("%c/%s/%d/%d/%d", k.Kind, k.Layer, k.Z, k.X, k.Y)
}

// Resolve fetches one tile and returns a ready frame (vector tiles are
// gunzipped so clients get raw MVT).
func Resolve(ctx context.Context, src Source, key string, haveETag string) *Frame {
	f := &Frame{Type: TypeTile, Key: key}
	k, err := ParseKey(key)
	if err != nil {
		f.Status, f.Data = StatusError, []byte(err.Error())
		return f
	}
	var b []byte
	var enc string
	if k.Kind == 't' {
		layer, frame, _ := strings.Cut(k.Layer, "@")
		if fs, ok := src.(FrameSource); ok {
			b, err = fs.RasterFrame(ctx, layer, frame, k.Z, k.X, k.Y)
		} else if frame == "" {
			b, _, err = src.Raster(ctx, layer, k.Z, k.X, k.Y)
		} else {
			err = fmt.Errorf("time frames not supported by this source")
		}
	} else {
		b, enc, err = src.Vector(ctx, k.Layer, k.Z, k.X, k.Y)
	}
	if err != nil {
		if ctx.Err() != nil {
			f.Status = StatusCancelled
		} else if errors.Is(err, ErrNotFound) || strings.Contains(err.Error(), "not found") {
			f.Status = StatusNotFound
		} else {
			f.Status, f.Data = StatusError, []byte(err.Error())
		}
		return f
	}
	if enc == "gzip" || (len(b) > 2 && b[0] == 0x1f && b[1] == 0x8b) {
		if g, err := Gunzip(b); err == nil {
			b = g
		}
	}
	f.ETag = ETag(b)
	if haveETag != "" && haveETag == f.ETag {
		f.Status = StatusNotModified
		return f
	}
	f.Data = b
	return f
}

func Gunzip(b []byte) ([]byte, error) {
	r, err := gzip.NewReader(bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	defer r.Close()
	return io.ReadAll(io.LimitReader(r, maxFrameData))
}
