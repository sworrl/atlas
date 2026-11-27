package store

import (
	"container/list"
	"hash/fnv"
	"sync"
	"sync/atomic"
	"time"
)

// RAM is the first tier: a sharded, byte-capped LRU of tile bodies.
// Entries may carry an expiry (live layers); zero means no expiry.
type RAM struct {
	shards [32]ramShard
	hits   atomic.Int64
	misses atomic.Int64
}

type ramShard struct {
	mu    sync.Mutex
	cap   int64
	size  int64
	ll    *list.List
	items map[string]*list.Element
}

type ramEntry struct {
	key  string
	val  []byte
	meta string // e.g. content-encoding
	exp  int64
}

func NewRAM(capBytes int64) *RAM {
	r := &RAM{}
	for i := range r.shards {
		r.shards[i] = ramShard{cap: capBytes / int64(len(r.shards)), ll: list.New(), items: map[string]*list.Element{}}
	}
	return r
}

func (r *RAM) shard(k string) *ramShard {
	h := fnv.New32a()
	h.Write([]byte(k))
	return &r.shards[h.Sum32()%uint32(len(r.shards))]
}

func (r *RAM) Get(k string) ([]byte, string, bool) {
	if r == nil {
		return nil, "", false
	}
	s := r.shard(k)
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.items[k]
	if !ok {
		r.misses.Add(1)
		return nil, "", false
	}
	en := e.Value.(*ramEntry)
	if en.exp != 0 && time.Now().Unix() > en.exp {
		s.remove(e)
		r.misses.Add(1)
		return nil, "", false
	}
	s.ll.MoveToFront(e)
	r.hits.Add(1)
	return en.val, en.meta, true
}

// Has reports presence without counting as a hit (used by prefetch).
func (r *RAM) Has(k string) bool {
	if r == nil {
		return false
	}
	s := r.shard(k)
	s.mu.Lock()
	_, ok := s.items[k]
	s.mu.Unlock()
	return ok
}

func (r *RAM) Put(k string, v []byte, meta string, ttl time.Duration) {
	if r == nil || len(v) == 0 {
		return
	}
	s := r.shard(k)
	sz := int64(len(v) + len(k) + 64)
	if sz > s.cap/8 {
		return
	}
	var exp int64
	if ttl > 0 {
		exp = time.Now().Add(ttl).Unix()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if e, ok := s.items[k]; ok {
		s.remove(e)
	}
	s.items[k] = s.ll.PushFront(&ramEntry{k, v, meta, exp})
	s.size += sz
	for s.size > s.cap && s.ll.Len() > 0 {
		s.remove(s.ll.Back())
	}
}

func (r *RAM) DeletePrefix(prefix string) {
	if r == nil {
		return
	}
	for i := range r.shards {
		s := &r.shards[i]
		s.mu.Lock()
		for k, e := range s.items {
			if len(k) >= len(prefix) && k[:len(prefix)] == prefix {
				s.remove(e)
			}
		}
		s.mu.Unlock()
	}
}

func (s *ramShard) remove(e *list.Element) {
	en := e.Value.(*ramEntry)
	s.ll.Remove(e)
	delete(s.items, en.key)
	s.size -= int64(len(en.val) + len(en.key) + 64)
}

type RAMStats struct{ Bytes, Cap, Entries, Hits, Misses int64 }

func (r *RAM) Stats() RAMStats {
	if r == nil {
		return RAMStats{}
	}
	var st RAMStats
	for i := range r.shards {
		s := &r.shards[i]
		s.mu.Lock()
		st.Bytes += s.size
		st.Cap += s.cap
		st.Entries += int64(len(s.items))
		s.mu.Unlock()
	}
	st.Hits, st.Misses = r.hits.Load(), r.misses.Load()
	return st
}
