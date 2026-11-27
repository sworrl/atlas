package worksheets

import (
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

func openTestDB(t *testing.T) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func writeTestSeedDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	lat1, lon1 := 39.74, -104.99
	lat2, lon2 := 39.75, -104.98
	seed := Document{
		ID:        "sample-list",
		Kind:      "call-tracker",
		Title:     "Sample Shared Worksheet",
		Subtitle:  "Generic test fixture",
		PublicLAN: true,
		Rev:       1,
		Anchors: []Anchor{
			{ID: "anchor-1", Name: "Downtown Hub", Short: "Hub", Address: "100 Main St, Denver, CO", Lat: 39.7392, Lon: -104.9903, Core: true},
		},
		Items: []Item{
			{ID: "alpha-site", Priority: 1, Name: "Alpha Site", Area: "Central", Lat: &lat1, Lon: &lon1},
			{ID: "beta-site", Priority: 2, Name: "Beta Site", Area: "North", StayedBefore: true, Lat: &lat2, Lon: &lon2},
		},
		Restricted: []RestrictedItem{
			{Name: "Excluded Site", City: "Denver", AreaGroup: "Metro", RuleBadge: "RESTRICTED", Reason: "Test restriction"},
		},
	}
	b, _ := json.MarshalIndent(seed, "", "  ")
	if err := os.WriteFile(filepath.Join(dir, "sample-list.json"), b, 0644); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestRuntimeSeedAndEmptyBoot(t *testing.T) {
	// Empty seedDir should start cleanly with zero worksheets bundled
	emptyStore, err := Open(openTestDB(t), "")
	if err != nil {
		t.Fatal(err)
	}
	if err := emptyStore.EnsureSeeds(); err != nil {
		t.Fatal(err)
	}
	list, err := emptyStore.List()
	if err != nil || len(list) != 0 {
		t.Fatalf("expected 0 worksheets on clean boot, got %d (%v)", len(list), err)
	}

	// Runtime seedDir loads custom deployment worksheets without hardcoding them in Go
	seedDir := writeTestSeedDir(t)
	st, err := Open(openTestDB(t), seedDir)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.EnsureSeeds(); err != nil {
		t.Fatal(err)
	}
	if err := st.EnsureSeeds(); err != nil {
		t.Fatal(err)
	}

	doc, events, err := st.Get("sample-list")
	if err != nil {
		t.Fatal(err)
	}
	if len(doc.Items) != 2 || len(doc.Anchors) != 1 || len(doc.Restricted) != 1 {
		t.Fatalf("unexpected seed counts: items=%d anchors=%d restricted=%d", len(doc.Items), len(doc.Anchors), len(doc.Restricted))
	}
	if len(events) == 0 {
		t.Fatalf("expected initial seed event")
	}
}

func TestPatchMergeAndSSE(t *testing.T) {
	st, err := Open(openTestDB(t), writeTestSeedDir(t))
	if err != nil {
		t.Fatal(err)
	}
	_ = st.EnsureSeeds()

	ch := st.Subscribe("sample-list")
	defer st.Unsubscribe("sample-list", ch)

	mr := "1200"
	_, entry, _, err := st.PatchEntry("sample-list", "alpha-site", EntryPatch{
		Actor:       "User A",
		Checks:      map[string]bool{"spokeToPerson": true, "availConfirmed": true},
		MonthlyRate: &mr,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !entry.Checks["spokeToPerson"] || !entry.Checks["availConfirmed"] || entry.MonthlyRate != "1200" {
		t.Fatalf("unexpected entry after first patch: %+v", entry)
	}

	sw := "Front Desk"
	_, entry2, _, err := st.PatchEntry("sample-list", "alpha-site", EntryPatch{
		Actor:     "User B",
		Checks:    map[string]bool{"shortlisted": true},
		SpokeWith: &sw,
		CallLogAdd: &CallLogEntry{
			Actor:   "User B",
			Outcome: "Spoke - Confirmed Avail",
			Note:    "Quote valid for 7 days",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !entry2.Checks["spokeToPerson"] || !entry2.Checks["availConfirmed"] || !entry2.Checks["shortlisted"] {
		t.Fatalf("earlier checks clobbered: %+v", entry2.Checks)
	}
	if entry2.MonthlyRate != "1200" || entry2.SpokeWith != "Front Desk" {
		t.Fatalf("scalar merge failed: %+v", entry2)
	}
	if len(entry2.CallLog) != 1 || entry2.CallLog[0].Note != "Quote valid for 7 days" {
		t.Fatalf("call log missing: %+v", entry2.CallLog)
	}

	for i := 0; i < 2; i++ {
		select {
		case ev := <-ch:
			if ev.Type != "entry" || ev.ItemID != "alpha-site" {
				t.Fatalf("unexpected SSE event: %+v", ev)
			}
		case <-time.After(time.Second):
			t.Fatalf("timed out waiting for SSE event %d", i)
		}
	}
}

func TestAddDeleteImportAndReset(t *testing.T) {
	st, err := Open(openTestDB(t), writeTestSeedDir(t))
	if err != nil {
		t.Fatal(err)
	}
	_ = st.EnsureSeeds()

	lat, lon := 39.76, -104.97
	_, item, err := st.AddItem("sample-list", Item{
		Name: "Gamma Backup Site",
		Lat:  &lat,
		Lon:  &lon,
	}, "User A")
	if err != nil {
		t.Fatal(err)
	}
	doc, err := st.DeleteItem("sample-list", item.ID, "User A")
	if err != nil {
		t.Fatal(err)
	}
	if len(doc.Items) != 2 {
		t.Fatalf("expected 2 items after delete, got %d", len(doc.Items))
	}

	legacy := map[string]any{
		"parks": []map[string]any{
			{"id": "p1", "priority": 1, "name": "Imported Location"},
		},
		"entries": map[string]any{
			"p1": map[string]any{
				"checks":      map[string]bool{"shortlisted": true},
				"monthlyRate": "950",
			},
		},
	}
	raw, _ := json.Marshal(legacy)
	rep, err := st.Replace("sample-list", raw, "User A")
	if err != nil {
		t.Fatal(err)
	}
	if len(rep.Items) != 1 || rep.Entries["p1"].MonthlyRate != "950" || !rep.Entries["p1"].Checks["shortlisted"] {
		t.Fatalf("legacy import mismatch: %+v", rep)
	}

	resetDoc, err := st.Reset("sample-list", "User A")
	if err != nil {
		t.Fatal(err)
	}
	if len(resetDoc.Items) != 2 || resetDoc.Items[0].ID != "alpha-site" {
		t.Fatalf("expected seed restore on reset, got %+v", resetDoc.Items)
	}
}

func TestPatchAnchor(t *testing.T) {
	st, err := Open(openTestDB(t), writeTestSeedDir(t))
	if err != nil {
		t.Fatal(err)
	}
	_ = st.EnsureSeeds()

	doc, anc, summary, err := st.PatchAnchor("sample-list", "anchor-1", true, "User A")
	if err != nil {
		t.Fatal(err)
	}
	if !anc.Assigned || summary != "Assigned destination: Downtown Hub" || doc.Rev != 2 {
		t.Fatalf("unexpected assign result: anc=%+v summary=%q rev=%d", anc, summary, doc.Rev)
	}

	gotDoc, events, err := st.Get("sample-list")
	if err != nil {
		t.Fatal(err)
	}
	if !gotDoc.Anchors[0].Assigned {
		t.Fatal("expected anchor assignment persisted")
	}
	if len(events) == 0 || events[0].Summary != "Assigned destination: Downtown Hub" {
		t.Fatalf("expected assignment activity event, got %+v", events)
	}

	doc2, anc2, _, err := st.PatchAnchor("sample-list", "anchor-1", false, "User B")
	if err != nil {
		t.Fatal(err)
	}
	if anc2.Assigned || doc2.Anchors[0].Assigned {
		t.Fatal("expected anchor unassign to clear Assigned")
	}

	if _, _, _, err := st.PatchAnchor("sample-list", "missing-anchor", true, "User A"); err != ErrAnchorNF {
		t.Fatalf("expected ErrAnchorNF, got %v", err)
	}
}
