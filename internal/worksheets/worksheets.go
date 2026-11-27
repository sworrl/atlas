// Package worksheets provides persistent SQLite storage, concurrency-safe
// atomic field/checkbox merging, JSON import normalization, and real-time SSE
// fan-out for collaborative LAN worksheets inside Atlas.
package worksheets

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

var (
	ErrNotFound = errors.New("worksheet not found")
	ErrItemNF   = errors.New("worksheet item not found")
	ErrAnchorNF = errors.New("worksheet anchor not found")
)

// CheckboxItem defines a single boolean field inside a CheckboxGroup.
type CheckboxItem struct {
	Key   string `json:"key"`
	Label string `json:"label"`
}

// CheckboxGroup groups related status/confirmation toggles.
type CheckboxGroup struct {
	Title     string         `json:"title"`
	TintClass string         `json:"tintClass,omitempty"`
	Items     []CheckboxItem `json:"items"`
}

// Checklist holds call script prompts shown at the top of a worksheet.
type Checklist struct {
	MentionUpFront []string `json:"mentionUpFront"`
	AskEveryCall   []string `json:"askEveryCall"`
}

// Config holds worksheet-level display and calculation settings.
type Config struct {
	StayLabel       string          `json:"stayLabel,omitempty"`
	Nights          int             `json:"nights,omitempty"`
	MonthsEst       float64         `json:"monthsEst,omitempty"`
	DefaultHospital string          `json:"defaultHospital,omitempty"`
	AnchorHeading   string          `json:"anchorHeading,omitempty"`
	VerifyBanner    string          `json:"verifyBanner,omitempty"`
	RestrictedTitle string          `json:"restrictedTitle,omitempty"`
	MapZoom         string          `json:"mapZoom,omitempty"`
	Checklist       Checklist       `json:"checklist"`
	CheckboxGroups  []CheckboxGroup `json:"checkboxGroups"`
}

// Anchor is a reference location on the map (e.g. a workplace, hospital, or transit hub).
type Anchor struct {
	ID       string  `json:"id"`
	Name     string  `json:"name"`
	Short    string  `json:"short"`
	Group    string  `json:"group,omitempty"`
	Address  string  `json:"address"`
	Phone    string  `json:"phone"`
	Lat      float64 `json:"lat"`
	Lon      float64 `json:"lon"`
	Core     bool    `json:"core"`
	Assigned bool    `json:"assigned,omitempty"`
}

// Item is an active site, property, campground, or location in the worksheet.
type Item struct {
	ID           string   `json:"id"`
	Priority     int      `json:"priority"`
	Name         string   `json:"name"`
	Area         string   `json:"area"`
	StayedBefore bool     `json:"stayedBefore,omitempty"`
	AgeBadge     string   `json:"ageBadge"`
	VerifyKids   bool     `json:"verifyKids"`
	Phone        string   `json:"phone"`
	AltPhone     string   `json:"altPhone"`
	Address      string   `json:"address"`
	Lat          *float64 `json:"lat,omitempty"`
	Lon          *float64 `json:"lon,omitempty"`
	OnlineStatus string   `json:"onlineStatus"`
	OpenOnline   bool     `json:"openOnline"`
	Pool         string   `json:"pool"`
	HotTub       string   `json:"hotTub"`
	HasHotTub    bool     `json:"hasHotTub"`
	Laundry      string   `json:"laundry"`
	DogPark      string   `json:"dogPark"`
	Playground   string   `json:"playground"`
	Gym          string   `json:"gym"`
	URL          string   `json:"url"`
	DefaultPrice string   `json:"defaultPrice"`
	Notes        string   `json:"notes"`
	IsCustom     bool     `json:"isCustom"`
}

// CallLogEntry records a timestamped outreach call or note event.
type CallLogEntry struct {
	At      string `json:"at"`
	Actor   string `json:"actor"`
	Outcome string `json:"outcome"`
	Note    string `json:"note"`
}

// Entry stores the live collaborative tracking state for a single Item.
type Entry struct {
	Checks         map[string]bool `json:"checks"`
	MonthlyRate    string          `json:"monthlyRate"`
	FullStayTotal  string          `json:"fullStayTotal"`
	ElectricPolicy string          `json:"electricPolicy"`
	ExtraFees      string          `json:"extraFees"`
	Deposit        string          `json:"deposit"`
	TaxCardNote    string          `json:"taxCardNote"`
	SpokeWith      string          `json:"spokeWith"`
	SiteType       string          `json:"siteType"`
	CustomNotes    string          `json:"customNotes"`
	Rating         int             `json:"rating"`
	CallLog        []CallLogEntry  `json:"callLog"`
	UpdatedAt      int64           `json:"updatedAt"`
	UpdatedBy      string          `json:"updatedBy"`
}

// RestrictedItem stores a Do-Not-Call / excluded location.
type RestrictedItem struct {
	Name      string `json:"name"`
	City      string `json:"city"`
	AreaGroup string `json:"areaGroup"`
	RuleBadge string `json:"ruleBadge"`
	Reason    string `json:"reason"`
	Notes     string `json:"notes"`
}

// Document is the complete state of one collaborative worksheet.
type Document struct {
	ID         string           `json:"id"`
	Kind       string           `json:"kind"`
	Title      string           `json:"title"`
	Subtitle   string           `json:"subtitle"`
	PublicLAN  bool             `json:"public_lan"`
	Rev        int64            `json:"rev"`
	UpdatedAt  int64            `json:"updated_at"`
	Config     Config           `json:"config"`
	Anchors    []Anchor         `json:"anchors"`
	Items      []Item           `json:"items"`
	Entries    map[string]Entry `json:"entries"`
	Restricted []RestrictedItem `json:"restricted"`
}

// ActivityEvent is persisted in worksheet_events for the live activity log.
type ActivityEvent struct {
	ID          int64  `json:"id"`
	WorksheetID string `json:"worksheet_id"`
	Rev         int64  `json:"rev"`
	Actor       string `json:"actor"`
	Summary     string `json:"summary"`
	CreatedAt   int64  `json:"created_at"`
}

// Summary is returned by List().
type Summary struct {
	ID              string `json:"id"`
	Kind            string `json:"kind"`
	Title           string `json:"title"`
	Subtitle        string `json:"subtitle"`
	PublicLAN       bool   `json:"public_lan"`
	Rev             int64  `json:"rev"`
	UpdatedAt       int64  `json:"updated_at"`
	ItemCount       int    `json:"item_count"`
	AnchorCount     int    `json:"anchor_count"`
	RestrictedCount int    `json:"restricted_count"`
	CalledCount     int    `json:"called_count"`
	Shortlisted     int    `json:"shortlisted"`
	Booked          int    `json:"booked"`
}

// EntryPatch allows partial updates to a single item's tracking state.
type EntryPatch struct {
	Actor          string          `json:"actor,omitempty"`
	Checks         map[string]bool `json:"checks,omitempty"`
	MonthlyRate    *string         `json:"monthlyRate,omitempty"`
	FullStayTotal  *string         `json:"fullStayTotal,omitempty"`
	ElectricPolicy *string         `json:"electricPolicy,omitempty"`
	ExtraFees      *string         `json:"extraFees,omitempty"`
	Deposit        *string         `json:"deposit,omitempty"`
	TaxCardNote    *string         `json:"taxCardNote,omitempty"`
	SpokeWith      *string         `json:"spokeWith,omitempty"`
	SiteType       *string         `json:"siteType,omitempty"`
	CustomNotes    *string         `json:"customNotes,omitempty"`
	Rating         *int            `json:"rating,omitempty"`
	CallLogAdd     *CallLogEntry   `json:"callLogAdd,omitempty"`
}

// Event is pushed over SSE to connected LAN clients.
type Event struct {
	Type        string    `json:"type"` // "entry" | "doc"
	WorksheetID string    `json:"worksheet_id"`
	Rev         int64     `json:"rev"`
	Actor       string    `json:"actor,omitempty"`
	Summary     string    `json:"summary,omitempty"`
	ItemID      string    `json:"item_id,omitempty"`
	Entry       *Entry    `json:"entry,omitempty"`
	Document    *Document `json:"document,omitempty"`
	UpdatedAt   int64     `json:"updated_at"`
}

// Store manages persisted worksheets, optional runtime seed loading, and SSE subscriptions.
type Store struct {
	db      *sql.DB
	seedDir string
	mu      sync.Mutex
	subs    map[string]map[chan Event]struct{}
	subM    sync.Mutex
}

// Open initializes tables on db and returns a Store. seedDir may be empty;
// if non-empty, *.json seed files inside it are loaded on EnsureSeeds().
func Open(db *sql.DB, seedDir string) (*Store, error) {
	if db == nil {
		return nil, errors.New("nil db")
	}
	for _, q := range []string{
		`CREATE TABLE IF NOT EXISTS worksheets (
			id TEXT PRIMARY KEY,
			kind TEXT NOT NULL,
			title TEXT NOT NULL,
			subtitle TEXT NOT NULL DEFAULT '',
			public_lan INTEGER NOT NULL DEFAULT 1,
			rev INTEGER NOT NULL DEFAULT 1,
			updated_at INTEGER NOT NULL,
			doc_json TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS worksheet_events (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			worksheet_id TEXT NOT NULL,
			rev INTEGER NOT NULL,
			actor TEXT NOT NULL DEFAULT '',
			summary TEXT NOT NULL DEFAULT '',
			created_at INTEGER NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_ws_events_ws ON worksheet_events(worksheet_id, id DESC)`,
	} {
		if _, err := db.Exec(q); err != nil {
			return nil, err
		}
	}
	return &Store{
		db:      db,
		seedDir: strings.TrimSpace(seedDir),
		subs:    map[string]map[chan Event]struct{}{},
	}, nil
}

func defaultEntry() Entry {
	return Entry{
		Checks:         map[string]bool{},
		ElectricPolicy: "Unconfirmed",
		CallLog:        []CallLogEntry{},
	}
}

func genericTemplateConfig(kind string) Config {
	if kind == "call-tracker" || kind == "rv-call-tracker" {
		return Config{
			MonthsEst: 1,
			Checklist: Checklist{MentionUpFront: []string{}, AskEveryCall: []string{}},
			CheckboxGroups: []CheckboxGroup{
				{
					Title: "Contact Attempted",
					Items: []CheckboxItem{
						{Key: "calledNoAnswer", Label: "Called - No Answer"},
						{Key: "leftVoicemail", Label: "Left Voicemail / Awaiting Callback"},
						{Key: "sentEmailForm", Label: "Sent Email / Online Form"},
						{Key: "callbackReceived", Label: "Callback Received"},
						{Key: "spokeToPerson", Label: "Spoke to a Person"},
					},
				},
				{
					Title: "Availability & Fit Confirmed",
					Items: []CheckboxItem{
						{Key: "availConfirmed", Label: "Dates Availability Confirmed"},
						{Key: "hookupConfirmed", Label: "Utilities / Hookups Confirmed"},
						{Key: "rulesApproved", Label: "Household / Pet Rules Approved"},
						{Key: "amenitiesConfirmed", Label: "Amenities Status Confirmed"},
						{Key: "discountAsked", Label: "Discounts Asked"},
						{Key: "splitSiteRequired", Label: "Split-Site Required"},
						{Key: "onWaitlist", Label: "On Waitlist"},
					},
				},
				{
					Title: "Decision / Outcome",
					Items: []CheckboxItem{
						{Key: "awaitingQuote", Label: "Awaiting Written Quote"},
						{Key: "noAvailability", Label: "No Availability / Full"},
						{Key: "ruledOut", Label: "Ruled Out (Price / Rules / Fit)"},
						{Key: "shortlisted", Label: "Shortlisted"},
						{Key: "booked", Label: "Booked / Deposit Paid"},
					},
				},
			},
		}
	}
	return Config{
		MonthsEst: 1,
		Checklist: Checklist{MentionUpFront: []string{}, AskEveryCall: []string{}},
		CheckboxGroups: []CheckboxGroup{
			{Title: "Contact", Items: []CheckboxItem{{Key: "calledNoAnswer", Label: "Contacted"}, {Key: "spokeToPerson", Label: "Verified"}}},
			{Title: "Status", Items: []CheckboxItem{{Key: "availConfirmed", Label: "Confirmed"}, {Key: "shortlisted", Label: "Shortlisted"}, {Key: "booked", Label: "Selected"}, {Key: "ruledOut", Label: "Ruled Out"}}},
		},
	}
}

func normalizeDoc(d *Document) {
	if d.ID == "" {
		d.ID = "worksheet-" + fmt.Sprintf("%d", time.Now().UnixMilli())
	}
	if d.Kind == "" {
		d.Kind = "location-checklist"
	}
	if d.Rev < 1 {
		d.Rev = 1
	}
	if d.Entries == nil {
		d.Entries = map[string]Entry{}
	}
	for _, it := range d.Items {
		e, ok := d.Entries[it.ID]
		if !ok {
			e = defaultEntry()
		}
		if e.Checks == nil {
			e.Checks = map[string]bool{}
		}
		if e.ElectricPolicy == "" {
			e.ElectricPolicy = "Unconfirmed"
		}
		if e.CallLog == nil {
			e.CallLog = []CallLogEntry{}
		}
		d.Entries[it.ID] = e
	}
	if d.Anchors == nil {
		d.Anchors = []Anchor{}
	}
	if d.Items == nil {
		d.Items = []Item{}
	}
	if d.Restricted == nil {
		d.Restricted = []RestrictedItem{}
	}
	sort.SliceStable(d.Items, func(i, j int) bool {
		pi, pj := d.Items[i].Priority, d.Items[j].Priority
		if pi == 0 {
			pi = 999
		}
		if pj == 0 {
			pj = 999
		}
		return pi < pj
	})
}

func loadSeedFile(path string) (*Document, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var d Document
	if err := json.Unmarshal(raw, &d); err != nil {
		return nil, err
	}
	normalizeDoc(&d)
	return &d, nil
}

// EnsureSeeds loads any runtime *.json seed files from seedDir that are not yet
// present in SQLite. Never overwrites existing live worksheets on restart.
func (s *Store) EnsureSeeds() error {
	if s.seedDir == "" {
		return nil
	}
	files, err := filepath.Glob(filepath.Join(s.seedDir, "*.json"))
	if err != nil || len(files) == 0 {
		return nil
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	for _, f := range files {
		doc, err := loadSeedFile(f)
		if err != nil {
			continue
		}
		var exists int
		if err := s.db.QueryRow(`SELECT COUNT(1) FROM worksheets WHERE id = ?`, doc.ID).Scan(&exists); err != nil {
			return err
		}
		if exists > 0 {
			continue
		}
		now := time.Now().UnixMilli()
		doc.UpdatedAt = now
		if doc.Rev < 1 {
			doc.Rev = 1
		}
		b, err := json.Marshal(doc)
		if err != nil {
			return err
		}
		pub := 0
		if doc.PublicLAN {
			pub = 1
		}
		if _, err := s.db.Exec(
			`INSERT INTO worksheets(id, kind, title, subtitle, public_lan, rev, updated_at, doc_json) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
			doc.ID, doc.Kind, doc.Title, doc.Subtitle, pub, doc.Rev, doc.UpdatedAt, string(b),
		); err != nil {
			return err
		}
		_, _ = s.db.Exec(
			`INSERT INTO worksheet_events(worksheet_id, rev, actor, summary, created_at) VALUES(?, ?, ?, ?, ?)`,
			doc.ID, doc.Rev, "Atlas", fmt.Sprintf("Loaded runtime seed (%d items, %d anchors)", len(doc.Items), len(doc.Anchors)), now,
		)
	}
	return nil
}

// Subscribe listens for live SSE events on a worksheet id.
func (s *Store) Subscribe(id string) chan Event {
	ch := make(chan Event, 32)
	s.subM.Lock()
	if s.subs[id] == nil {
		s.subs[id] = map[chan Event]struct{}{}
	}
	s.subs[id][ch] = struct{}{}
	s.subM.Unlock()
	return ch
}

// Unsubscribe removes a listener and closes its channel.
func (s *Store) Unsubscribe(id string, ch chan Event) {
	s.subM.Lock()
	if m := s.subs[id]; m != nil {
		delete(m, ch)
		if len(m) == 0 {
			delete(s.subs, id)
		}
	}
	s.subM.Unlock()
	close(ch)
}

func (s *Store) broadcast(ev Event) {
	s.subM.Lock()
	defer s.subM.Unlock()
	for ch := range s.subs[ev.WorksheetID] {
		select {
		case ch <- ev:
		default:
		}
	}
}

func (s *Store) readDocLocked(id string) (*Document, error) {
	var raw string
	err := s.db.QueryRow(`SELECT doc_json FROM worksheets WHERE id = ?`, id).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	var d Document
	if err := json.Unmarshal([]byte(raw), &d); err != nil {
		return nil, err
	}
	normalizeDoc(&d)
	return &d, nil
}

func (s *Store) saveDocLocked(d *Document, actor, summary string) error {
	now := time.Now().UnixMilli()
	d.Rev++
	d.UpdatedAt = now
	normalizeDoc(d)
	b, err := json.Marshal(d)
	if err != nil {
		return err
	}
	pub := 0
	if d.PublicLAN {
		pub = 1
	}
	_, err = s.db.Exec(
		`INSERT INTO worksheets(id, kind, title, subtitle, public_lan, rev, updated_at, doc_json)
		 VALUES(?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(id) DO UPDATE SET
		   kind = excluded.kind,
		   title = excluded.title,
		   subtitle = excluded.subtitle,
		   public_lan = excluded.public_lan,
		   rev = excluded.rev,
		   updated_at = excluded.updated_at,
		   doc_json = excluded.doc_json`,
		d.ID, d.Kind, d.Title, d.Subtitle, pub, d.Rev, d.UpdatedAt, string(b),
	)
	if err != nil {
		return err
	}
	if summary != "" {
		_, _ = s.db.Exec(
			`INSERT INTO worksheet_events(worksheet_id, rev, actor, summary, created_at) VALUES(?, ?, ?, ?, ?)`,
			d.ID, d.Rev, cleanActor(actor), summary, now,
		)
	}
	return nil
}

func cleanActor(a string) string {
	a = strings.TrimSpace(a)
	if len(a) > 40 {
		a = a[:40]
	}
	if a == "" {
		return "LAN User"
	}
	return a
}

// List returns summaries of all stored worksheets ordered by updated_at DESC.
func (s *Store) List() ([]Summary, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	rows, err := s.db.Query(`SELECT doc_json FROM worksheets ORDER BY updated_at DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Summary{}
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err != nil {
			return nil, err
		}
		var d Document
		if err := json.Unmarshal([]byte(raw), &d); err != nil {
			continue
		}
		normalizeDoc(&d)
		sum := Summary{
			ID:              d.ID,
			Kind:            d.Kind,
			Title:           d.Title,
			Subtitle:        d.Subtitle,
			PublicLAN:       d.PublicLAN,
			Rev:             d.Rev,
			UpdatedAt:       d.UpdatedAt,
			ItemCount:       len(d.Items),
			AnchorCount:     len(d.Anchors),
			RestrictedCount: len(d.Restricted),
		}
		for _, it := range d.Items {
			e := d.Entries[it.ID]
			if hasCalled(e.Checks) {
				sum.CalledCount++
			}
			if e.Checks["shortlisted"] {
				sum.Shortlisted++
			}
			if e.Checks["booked"] {
				sum.Booked++
			}
		}
		out = append(out, sum)
	}
	return out, nil
}

func hasCalled(c map[string]bool) bool {
	for _, k := range []string{
		"calledNoAnswer", "leftVoicemail", "sentEmailForm", "callbackReceived",
		"spokeToPerson", "availConfirmed", "noAvailability", "ruledOut",
		"shortlisted", "booked",
	} {
		if c[k] {
			return true
		}
	}
	return false
}

// Get returns a full worksheet and recent activity events.
func (s *Store) Get(id string) (*Document, []ActivityEvent, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	d, err := s.readDocLocked(id)
	if err != nil {
		return nil, nil, err
	}
	events := s.recentEventsLocked(id, 35)
	return d, events, nil
}

func (s *Store) recentEventsLocked(id string, limit int) []ActivityEvent {
	rows, err := s.db.Query(
		`SELECT id, worksheet_id, rev, actor, summary, created_at FROM worksheet_events WHERE worksheet_id = ? ORDER BY id DESC LIMIT ?`,
		id, limit,
	)
	if err != nil {
		return []ActivityEvent{}
	}
	defer rows.Close()
	out := []ActivityEvent{}
	for rows.Next() {
		var ev ActivityEvent
		if rows.Scan(&ev.ID, &ev.WorksheetID, &ev.Rev, &ev.Actor, &ev.Summary, &ev.CreatedAt) == nil {
			out = append(out, ev)
		}
	}
	return out
}

// Create inserts a new blank worksheet.
func (s *Store) Create(id, kind, title, subtitle, actor string, publicLAN bool) (*Document, error) {
	s.mu.Lock()
	id = sanitizeID(id)
	if id == "" {
		id = sanitizeID(title)
	}
	if id == "" {
		id = fmt.Sprintf("ws-%d", time.Now().UnixMilli())
	}
	if kind == "" {
		kind = "call-tracker"
	}
	if strings.TrimSpace(title) == "" {
		title = "Shared Atlas Worksheet"
	}
	var existing int
	if err := s.db.QueryRow(`SELECT COUNT(1) FROM worksheets WHERE id = ?`, id).Scan(&existing); err == nil && existing > 0 {
		id = fmt.Sprintf("%s-%d", id, time.Now().Unix()%10000)
	}

	doc := &Document{
		ID:         id,
		Kind:       kind,
		Title:      strings.TrimSpace(title),
		Subtitle:   strings.TrimSpace(subtitle),
		PublicLAN:  publicLAN,
		Rev:        0,
		Config:     genericTemplateConfig(kind),
		Anchors:    []Anchor{},
		Items:      []Item{},
		Entries:    map[string]Entry{},
		Restricted: []RestrictedItem{},
	}
	if err := s.saveDocLocked(doc, actor, "Created worksheet: "+doc.Title); err != nil {
		s.mu.Unlock()
		return nil, err
	}
	s.mu.Unlock()

	s.broadcast(Event{
		Type:        "doc",
		WorksheetID: doc.ID,
		Rev:         doc.Rev,
		Actor:       cleanActor(actor),
		Document:    doc,
		UpdatedAt:   doc.UpdatedAt,
	})
	return doc, nil
}

// PatchEntry atomically merges partial checkbox/field/callLog edits for one item.
func (s *Store) PatchEntry(wsID, itemID string, p EntryPatch) (*Document, *Entry, string, error) {
	s.mu.Lock()
	d, err := s.readDocLocked(wsID)
	if err != nil {
		s.mu.Unlock()
		return nil, nil, "", err
	}
	var itemName string
	found := false
	for _, it := range d.Items {
		if it.ID == itemID {
			itemName = it.Name
			found = true
			break
		}
	}
	if !found {
		s.mu.Unlock()
		return nil, nil, "", ErrItemNF
	}

	actor := cleanActor(p.Actor)
	cur := d.Entries[itemID]
	if cur.Checks == nil {
		cur.Checks = map[string]bool{}
	}

	changedParts := []string{}
	for k, v := range p.Checks {
		if cur.Checks[k] != v {
			cur.Checks[k] = v
			if v {
				changedParts = append(changedParts, k)
			} else {
				changedParts = append(changedParts, "un-"+k)
			}
		}
	}
	if p.MonthlyRate != nil && cur.MonthlyRate != *p.MonthlyRate {
		cur.MonthlyRate = *p.MonthlyRate
		changedParts = append(changedParts, "monthly rate")
	}
	if p.FullStayTotal != nil && cur.FullStayTotal != *p.FullStayTotal {
		cur.FullStayTotal = *p.FullStayTotal
		changedParts = append(changedParts, "full stay total")
	}
	if p.ElectricPolicy != nil && cur.ElectricPolicy != *p.ElectricPolicy {
		cur.ElectricPolicy = *p.ElectricPolicy
		changedParts = append(changedParts, "electric policy")
	}
	if p.ExtraFees != nil && cur.ExtraFees != *p.ExtraFees {
		cur.ExtraFees = *p.ExtraFees
		changedParts = append(changedParts, "extra fees")
	}
	if p.Deposit != nil && cur.Deposit != *p.Deposit {
		cur.Deposit = *p.Deposit
		changedParts = append(changedParts, "deposit")
	}
	if p.TaxCardNote != nil && cur.TaxCardNote != *p.TaxCardNote {
		cur.TaxCardNote = *p.TaxCardNote
		changedParts = append(changedParts, "tax/fee note")
	}
	if p.SpokeWith != nil && cur.SpokeWith != *p.SpokeWith {
		cur.SpokeWith = *p.SpokeWith
		changedParts = append(changedParts, "spoke with")
	}
	if p.SiteType != nil && cur.SiteType != *p.SiteType {
		cur.SiteType = *p.SiteType
		changedParts = append(changedParts, "site type")
	}
	if p.CustomNotes != nil && cur.CustomNotes != *p.CustomNotes {
		cur.CustomNotes = *p.CustomNotes
		changedParts = append(changedParts, "notes")
	}
	if p.Rating != nil {
		r := *p.Rating
		if r < 0 {
			r = 0
		}
		if r > 5 {
			r = 5
		}
		if cur.Rating != r {
			cur.Rating = r
			changedParts = append(changedParts, fmt.Sprintf("rating %d/5", r))
		}
	}
	if p.CallLogAdd != nil {
		cl := *p.CallLogAdd
		if cl.At == "" {
			cl.At = time.Now().UTC().Format(time.RFC3339)
		}
		if cl.Actor == "" {
			cl.Actor = actor
		}
		cur.CallLog = append([]CallLogEntry{cl}, cur.CallLog...)
		if len(cur.CallLog) > 50 {
			cur.CallLog = cur.CallLog[:50]
		}
		changedParts = append(changedParts, "call log")
	}

	now := time.Now().UnixMilli()
	cur.UpdatedAt = now
	cur.UpdatedBy = actor
	d.Entries[itemID] = cur

	summary := fmt.Sprintf("Updated %s", itemName)
	if len(changedParts) > 0 {
		if len(changedParts) > 3 {
			summary = fmt.Sprintf("Updated %s (%s, +%d)", itemName, strings.Join(changedParts[:3], ", "), len(changedParts)-3)
		} else {
			summary = fmt.Sprintf("Updated %s (%s)", itemName, strings.Join(changedParts, ", "))
		}
	}
	if err := s.saveDocLocked(d, actor, summary); err != nil {
		s.mu.Unlock()
		return nil, nil, "", err
	}
	s.mu.Unlock()

	saved := d.Entries[itemID]
	s.broadcast(Event{
		Type:        "entry",
		WorksheetID: wsID,
		Rev:         d.Rev,
		Actor:       actor,
		Summary:     summary,
		ItemID:      itemID,
		Entry:       &saved,
		UpdatedAt:   d.UpdatedAt,
	})
	return d, &saved, summary, nil
}

// PatchAnchor toggles assignment state for a reference anchor/destination.
func (s *Store) PatchAnchor(wsID, anchorID string, assigned bool, actor string) (*Document, *Anchor, string, error) {
	s.mu.Lock()
	d, err := s.readDocLocked(wsID)
	if err != nil {
		s.mu.Unlock()
		return nil, nil, "", err
	}
	idx := -1
	for i := range d.Anchors {
		if d.Anchors[i].ID == anchorID {
			idx = i
			break
		}
	}
	if idx < 0 {
		s.mu.Unlock()
		return nil, nil, "", ErrAnchorNF
	}

	d.Anchors[idx].Assigned = assigned
	clean := cleanActor(actor)
	action := "Unassigned destination: "
	if assigned {
		action = "Assigned destination: "
	}
	summary := action + d.Anchors[idx].Name
	if err := s.saveDocLocked(d, clean, summary); err != nil {
		s.mu.Unlock()
		return nil, nil, "", err
	}
	saved := d.Anchors[idx]
	s.mu.Unlock()

	s.broadcast(Event{
		Type:        "doc",
		WorksheetID: wsID,
		Rev:         d.Rev,
		Actor:       clean,
		Summary:     summary,
		Document:    d,
		UpdatedAt:   d.UpdatedAt,
	})
	return d, &saved, summary, nil
}

// AddItem appends a new location or call target to the worksheet.
func (s *Store) AddItem(wsID string, item Item, actor string) (*Document, *Item, error) {
	s.mu.Lock()
	d, err := s.readDocLocked(wsID)
	if err != nil {
		s.mu.Unlock()
		return nil, nil, err
	}
	if strings.TrimSpace(item.Name) == "" {
		s.mu.Unlock()
		return nil, nil, errors.New("item name required")
	}
	if item.ID == "" {
		item.ID = sanitizeID(item.Name)
		if item.ID == "" {
			item.ID = fmt.Sprintf("custom-%d", time.Now().UnixMilli())
		}
	}
	for _, ex := range d.Items {
		if ex.ID == item.ID {
			item.ID = fmt.Sprintf("%s-%d", item.ID, time.Now().UnixMilli()%100000)
			break
		}
	}
	if item.Priority <= 0 {
		maxP := 0
		for _, ex := range d.Items {
			if ex.Priority > maxP {
				maxP = ex.Priority
			}
		}
		item.Priority = maxP + 1
	}
	item.IsCustom = true
	if item.AgeBadge == "" {
		item.AgeBadge = "STANDARD"
	}
	if item.DefaultPrice == "" {
		item.DefaultPrice = "Call for quote"
	}
	if item.Lat != nil && math.IsNaN(*item.Lat) {
		item.Lat = nil
	}
	if item.Lon != nil && math.IsNaN(*item.Lon) {
		item.Lon = nil
	}
	d.Items = append(d.Items, item)
	d.Entries[item.ID] = defaultEntry()
	summary := fmt.Sprintf("Added site: %s", item.Name)
	if err := s.saveDocLocked(d, actor, summary); err != nil {
		s.mu.Unlock()
		return nil, nil, err
	}
	s.mu.Unlock()

	s.broadcast(Event{
		Type:        "doc",
		WorksheetID: wsID,
		Rev:         d.Rev,
		Actor:       cleanActor(actor),
		Summary:     summary,
		Document:    d,
		UpdatedAt:   d.UpdatedAt,
	})
	return d, &item, nil
}

// UpdateItem updates metadata on an existing item.
func (s *Store) UpdateItem(wsID, itemID string, upd Item, actor string) (*Document, error) {
	s.mu.Lock()
	d, err := s.readDocLocked(wsID)
	if err != nil {
		s.mu.Unlock()
		return nil, err
	}
	idx := -1
	for i := range d.Items {
		if d.Items[i].ID == itemID {
			idx = i
			break
		}
	}
	if idx < 0 {
		s.mu.Unlock()
		return nil, ErrItemNF
	}
	upd.ID = itemID
	if upd.Priority == 0 {
		upd.Priority = d.Items[idx].Priority
	}
	upd.IsCustom = d.Items[idx].IsCustom
	d.Items[idx] = upd
	summary := fmt.Sprintf("Edited item details: %s", upd.Name)
	if err := s.saveDocLocked(d, actor, summary); err != nil {
		s.mu.Unlock()
		return nil, err
	}
	s.mu.Unlock()

	s.broadcast(Event{
		Type:        "doc",
		WorksheetID: wsID,
		Rev:         d.Rev,
		Actor:       cleanActor(actor),
		Summary:     summary,
		Document:    d,
		UpdatedAt:   d.UpdatedAt,
	})
	return d, nil
}

// DeleteItem removes an item and its entry.
func (s *Store) DeleteItem(wsID, itemID, actor string) (*Document, error) {
	s.mu.Lock()
	d, err := s.readDocLocked(wsID)
	if err != nil {
		s.mu.Unlock()
		return nil, err
	}
	kept := make([]Item, 0, len(d.Items))
	var removedName string
	for _, it := range d.Items {
		if it.ID == itemID {
			removedName = it.Name
			continue
		}
		kept = append(kept, it)
	}
	if removedName == "" {
		s.mu.Unlock()
		return nil, ErrItemNF
	}
	d.Items = kept
	delete(d.Entries, itemID)
	summary := fmt.Sprintf("Deleted %s", removedName)
	if err := s.saveDocLocked(d, actor, summary); err != nil {
		s.mu.Unlock()
		return nil, err
	}
	s.mu.Unlock()

	s.broadcast(Event{
		Type:        "doc",
		WorksheetID: wsID,
		Rev:         d.Rev,
		Actor:       cleanActor(actor),
		Summary:     summary,
		Document:    d,
		UpdatedAt:   d.UpdatedAt,
	})
	return d, nil
}

// AddRestricted appends an excluded location to the restricted directory.
func (s *Store) AddRestricted(wsID string, r RestrictedItem, actor string) (*Document, error) {
	s.mu.Lock()
	d, err := s.readDocLocked(wsID)
	if err != nil {
		s.mu.Unlock()
		return nil, err
	}
	if strings.TrimSpace(r.Name) == "" {
		s.mu.Unlock()
		return nil, errors.New("restricted entry name required")
	}
	if r.RuleBadge == "" {
		r.RuleBadge = "RESTRICTED"
	}
	if r.AreaGroup == "" {
		r.AreaGroup = r.City
	}
	d.Restricted = append([]RestrictedItem{r}, d.Restricted...)
	summary := fmt.Sprintf("Added restricted entry: %s (%s)", r.Name, r.RuleBadge)
	if err := s.saveDocLocked(d, actor, summary); err != nil {
		s.mu.Unlock()
		return nil, err
	}
	s.mu.Unlock()

	s.broadcast(Event{
		Type:        "doc",
		WorksheetID: wsID,
		Rev:         d.Rev,
		Actor:       cleanActor(actor),
		Summary:     summary,
		Document:    d,
		UpdatedAt:   d.UpdatedAt,
	})
	return d, nil
}

// Replace imports either a native Atlas Worksheet JSON or a standalone tracker JSON ({parks, entries}).
func (s *Store) Replace(wsID string, rawJSON []byte, actor string) (*Document, error) {
	s.mu.Lock()
	cur, err := s.readDocLocked(wsID)
	if err != nil {
		s.mu.Unlock()
		return nil, err
	}

	var probe map[string]json.RawMessage
	if err := json.Unmarshal(rawJSON, &probe); err != nil {
		s.mu.Unlock()
		return nil, fmt.Errorf("invalid JSON: %w", err)
	}

	if _, hasItems := probe["items"]; hasItems {
		var inc Document
		if err := json.Unmarshal(rawJSON, &inc); err != nil {
			s.mu.Unlock()
			return nil, err
		}
		inc.ID = wsID
		if inc.Kind == "" {
			inc.Kind = cur.Kind
		}
		if inc.Title == "" {
			inc.Title = cur.Title
		}
		if len(inc.Anchors) == 0 {
			inc.Anchors = cur.Anchors
		}
		if len(inc.Config.CheckboxGroups) == 0 {
			inc.Config = cur.Config
		}
		if len(inc.Restricted) == 0 {
			inc.Restricted = cur.Restricted
		}
		inc.Rev = cur.Rev
		summary := fmt.Sprintf("Imported JSON (%d items)", len(inc.Items))
		if err := s.saveDocLocked(&inc, actor, summary); err != nil {
			s.mu.Unlock()
			return nil, err
		}
		s.mu.Unlock()
		s.broadcast(Event{Type: "doc", WorksheetID: wsID, Rev: inc.Rev, Actor: cleanActor(actor), Summary: summary, Document: &inc, UpdatedAt: inc.UpdatedAt})
		return &inc, nil
	}

	if _, hasParks := probe["parks"]; hasParks {
		var legacy struct {
			Parks   []Item           `json:"parks"`
			Entries map[string]Entry `json:"entries"`
		}
		if err := json.Unmarshal(rawJSON, &legacy); err != nil {
			s.mu.Unlock()
			return nil, err
		}
		cur.Items = legacy.Parks
		for k, v := range legacy.Entries {
			cur.Entries[k] = v
		}
		summary := fmt.Sprintf("Imported tracker JSON (%d items)", len(cur.Items))
		if err := s.saveDocLocked(cur, actor, summary); err != nil {
			s.mu.Unlock()
			return nil, err
		}
		s.mu.Unlock()
		s.broadcast(Event{Type: "doc", WorksheetID: wsID, Rev: cur.Rev, Actor: cleanActor(actor), Summary: summary, Document: cur, UpdatedAt: cur.UpdatedAt})
		return cur, nil
	}

	s.mu.Unlock()
	return nil, errors.New("JSON must contain items or parks array")
}

// Reset restores runtime seed defaults if <seedDir>/<id>.json exists, or clears entries.
func (s *Store) Reset(wsID, actor string) (*Document, error) {
	s.mu.Lock()
	cur, err := s.readDocLocked(wsID)
	if err != nil {
		s.mu.Unlock()
		return nil, err
	}
	var next *Document
	if s.seedDir != "" {
		if seed, err := loadSeedFile(filepath.Join(s.seedDir, wsID+".json")); err == nil && seed.ID == wsID {
			seed.Rev = cur.Rev
			next = seed
		}
	}
	if next == nil {
		cur.Entries = map[string]Entry{}
		next = cur
	}
	summary := "Reset worksheet to defaults"
	if err := s.saveDocLocked(next, actor, summary); err != nil {
		s.mu.Unlock()
		return nil, err
	}
	s.mu.Unlock()

	s.broadcast(Event{
		Type:        "doc",
		WorksheetID: wsID,
		Rev:         next.Rev,
		Actor:       cleanActor(actor),
		Summary:     summary,
		Document:    next,
		UpdatedAt:   next.UpdatedAt,
	})
	return next, nil
}

func sanitizeID(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	var b strings.Builder
	prevDash := false
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			prevDash = false
		} else if !prevDash && b.Len() > 0 {
			b.WriteByte('-')
			prevDash = true
		}
		if b.Len() >= 48 {
			break
		}
	}
	return strings.Trim(b.String(), "-")
}
