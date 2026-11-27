// Package stream delivers many tiles over one connection: an HTTP batch
// endpoint (POST a list of tile keys, get one framed response streamed as
// tiles complete) and a WebTransport session (one bidirectional stream; the
// client sends wants / predictions / cancels, the server pushes frames).
//
// Tile keys:
//
//	t/<layer>/<z>/<x>/<y>   raster layer (same ids as /tiles/<layer>/...)
//	t/<layer>@<frame>/...   time layer frame (same as /tiles/<layer>/z/x/y?t=<frame>; see /api/frames/<layer>)
//	v/<set>/<z>/<x>/<y>     vector set   (same ids as /v/<set>/...), always sent uncompressed
//
// Frame (big-endian), repeated until the response/stream ends:
//
//	u8  type      1 = tile, 2 = info (JSON text in data, key empty)
//	u16 keyLen    then key bytes (UTF-8)
//	u8  status    0 ok, 1 not found / empty, 2 error (data = message), 3 not modified (etag matched), 4 cancelled
//	u8  etagLen   then etag bytes (hex FNV-1a 64 of the payload; empty unless status 0/3)
//	u32 dataLen   then data bytes
package stream

import (
	"bufio"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
)

const (
	TypeTile = 1
	TypeInfo = 2

	StatusOK          = 0
	StatusNotFound    = 1
	StatusError       = 2
	StatusNotModified = 3
	StatusCancelled   = 4

	maxFrameData = 64 << 20
)

type Frame struct {
	Type   byte
	Key    string
	Status byte
	ETag   string
	Data   []byte
}

// ETag is the content hash used by frames and edge revalidation.
func ETag(b []byte) string {
	h := fnv.New64a()
	h.Write(b)
	return fmt.Sprintf("%016x", h.Sum64())
}

func WriteFrame(w io.Writer, f *Frame) error {
	if len(f.Key) > 0xffff || len(f.ETag) > 0xff {
		return errors.New("frame key/etag too long")
	}
	hdr := make([]byte, 0, 1+2+len(f.Key)+1+1+len(f.ETag)+4)
	hdr = append(hdr, f.Type)
	hdr = binary.BigEndian.AppendUint16(hdr, uint16(len(f.Key)))
	hdr = append(hdr, f.Key...)
	hdr = append(hdr, f.Status, byte(len(f.ETag)))
	hdr = append(hdr, f.ETag...)
	hdr = binary.BigEndian.AppendUint32(hdr, uint32(len(f.Data)))
	if _, err := w.Write(hdr); err != nil {
		return err
	}
	_, err := w.Write(f.Data)
	return err
}

func ReadFrame(r *bufio.Reader) (*Frame, error) {
	f := &Frame{}
	var err error
	if f.Type, err = r.ReadByte(); err != nil {
		return nil, err
	}
	var b2 [2]byte
	if _, err = io.ReadFull(r, b2[:]); err != nil {
		return nil, err
	}
	key := make([]byte, binary.BigEndian.Uint16(b2[:]))
	if _, err = io.ReadFull(r, key); err != nil {
		return nil, err
	}
	f.Key = string(key)
	if f.Status, err = r.ReadByte(); err != nil {
		return nil, err
	}
	el, err := r.ReadByte()
	if err != nil {
		return nil, err
	}
	et := make([]byte, el)
	if _, err = io.ReadFull(r, et); err != nil {
		return nil, err
	}
	f.ETag = string(et)
	var b4 [4]byte
	if _, err = io.ReadFull(r, b4[:]); err != nil {
		return nil, err
	}
	n := binary.BigEndian.Uint32(b4[:])
	if n > maxFrameData {
		return nil, fmt.Errorf("frame too large: %d", n)
	}
	f.Data = make([]byte, n)
	_, err = io.ReadFull(r, f.Data)
	return f, err
}
