package server

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// The dashboard page type from its owner's side: creation, the config API,
// duplicate, workspace export/import and purge. The numbers a dashboard shows
// are tested in dashboard_query_test.go.

// dashNewPage creates a page through POST /api/pages and returns its id.
func dashNewPage(t *testing.T, s *Server, cookie string, body map[string]any) string {
	t.Helper()
	b, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal page body: %v", err)
	}
	rec := requestAs(t, s, cookie, "POST", "/api/pages", string(b))
	if rec.Code != 200 {
		t.Fatalf("create page: status %d: %s", rec.Code, rec.Body.String())
	}
	var p struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &p); err != nil || p.ID == "" {
		t.Fatalf("create page: no id in %s", rec.Body.String())
	}
	return p.ID
}

// dashCreate makes a dashboard titled "Ops" in ws, optionally under parent.
func dashCreate(t *testing.T, s *Server, cookie, ws, parent string) string {
	t.Helper()
	body := map[string]any{"title": "Ops", "type": "dashboard", "workspaceId": ws}
	if parent != "" {
		body["parentId"] = parent
	}
	return dashNewPage(t, s, cookie, body)
}

func dashGet(t *testing.T, s *Server, cookie, id string) *httptest.ResponseRecorder {
	t.Helper()
	return requestAs(t, s, cookie, "GET", "/api/dashboards/"+id, "")
}

func dashPut(t *testing.T, s *Server, cookie, id, body string) *httptest.ResponseRecorder {
	t.Helper()
	return requestAs(t, s, cookie, "PUT", "/api/dashboards/"+id, body)
}

// dashErrCode reads the {"error","code"} body of a failed request.
func dashErrCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var e struct {
		Code string `json:"code"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &e); err != nil {
		t.Fatalf("error body is not JSON: %s", rec.Body.String())
	}
	return e.Code
}

// dashErrReason reads the reason a dashboard_invalid answer names: the issue
// code the browser words.
func dashErrReason(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var e struct {
		Reason string `json:"reason"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &e); err != nil {
		t.Fatalf("error body is not JSON: %s", rec.Body.String())
	}
	return e.Reason
}

// dashStoredWidgets reads the widgets column straight from the table.
func dashStoredWidgets(t *testing.T, s *Server, id string) []dashboardWidget {
	t.Helper()
	var raw string
	if err := s.db.QueryRow(`SELECT widgets FROM dashboards WHERE page_id = ?`, id).Scan(&raw); err != nil {
		t.Fatalf("widgets of %s: %v", id, err)
	}
	var ws []dashboardWidget
	if err := json.Unmarshal([]byte(raw), &ws); err != nil {
		t.Fatalf("stored widgets of %s are not JSON: %v", id, err)
	}
	return ws
}

func TestDashboardCreateMakesConfigRow(t *testing.T) {
	s := testServer(t)
	admin, cookie := signedIn(t, s, "admin@example.test")
	ws := s.firstWorkspaceOf(t, admin)

	dash := dashCreate(t, s, cookie, ws, "")
	var typ string
	if err := s.db.QueryRow(`SELECT type FROM pages WHERE id = ?`, dash).Scan(&typ); err != nil {
		t.Fatalf("page row: %v", err)
	}
	if typ != "dashboard" {
		t.Errorf("pages.type = %q, want dashboard", typ)
	}
	var rows int
	s.db.QueryRow(`SELECT COUNT(*) FROM dashboards WHERE page_id = ?`, dash).Scan(&rows)
	if rows != 1 {
		t.Errorf("dashboards rows = %d, want 1", rows)
	}

	rec := dashGet(t, s, cookie, dash)
	if rec.Code != 200 {
		t.Fatalf("GET dashboard: status %d: %s", rec.Code, rec.Body.String())
	}
	var cfg dashboardConfig
	if err := json.Unmarshal(rec.Body.Bytes(), &cfg); err != nil {
		t.Fatalf("GET dashboard body: %v", err)
	}
	if len(cfg.Widgets) != 0 {
		t.Errorf("new dashboard has %d widgets, want 0", len(cfg.Widgets))
	}
	if cfg.ConfigVersion != 1 {
		t.Errorf("configVersion = %d, want 1", cfg.ConfigVersion)
	}

	// An unknown type is not an error: it becomes a plain document, and a
	// document has no dashboard row and no dashboard endpoint.
	rec = requestAs(t, s, cookie, "POST", "/api/pages", `{"title":"Nope","type":"bogus","workspaceId":"`+ws+`"}`)
	if rec.Code != 200 {
		t.Fatalf("create bogus type: status %d: %s", rec.Code, rec.Body.String())
	}
	var p struct {
		ID string `json:"id"`
	}
	json.Unmarshal(rec.Body.Bytes(), &p)
	var docType string
	if err := s.db.QueryRow(`SELECT type FROM pages WHERE id = ?`, p.ID).Scan(&docType); err != nil {
		t.Fatalf("bogus page row: %v", err)
	}
	if docType != "doc" {
		t.Errorf("bogus type stored as %q, want doc", docType)
	}
	s.db.QueryRow(`SELECT COUNT(*) FROM dashboards WHERE page_id = ?`, p.ID).Scan(&rows)
	if rows != 0 {
		t.Errorf("doc page has %d dashboards rows, want 0", rows)
	}
	if rec := dashGet(t, s, cookie, p.ID); rec.Code != 404 {
		t.Errorf("GET dashboard on a doc: status %d, want 404", rec.Code)
	}
}

func TestDashboardPutValidates(t *testing.T) {
	s := testServer(t)
	admin, cookie := signedIn(t, s, "admin@example.test")
	ws := s.firstWorkspaceOf(t, admin)
	col := s.makeCollection(t, ws, admin, "Tasks", `[{"id":"points","name":"Points","type":"number"}]`)
	dash := dashCreate(t, s, cookie, ws, "")

	t.Run("valid metric fills W and H", func(t *testing.T) {
		body := `{"widgets":[{"id":"w1","type":"metric","title":"Count","w":0,"h":0,"source":"` + col + `"}]}`
		rec := dashPut(t, s, cookie, dash, body)
		if rec.Code != 200 {
			t.Fatalf("PUT valid widget: status %d: %s", rec.Code, rec.Body.String())
		}
		stored := dashStoredWidgets(t, s, dash)
		if len(stored) != 1 {
			t.Fatalf("stored %d widgets, want 1", len(stored))
		}
		if stored[0].W != 4 || stored[0].H != 2 {
			t.Errorf("stored W/H = %d/%d, want 4/2 defaults", stored[0].W, stored[0].H)
		}
	})

	t.Run("chart without groupBy", func(t *testing.T) {
		body := `{"widgets":[{"id":"b1","type":"bar","title":"By status","w":6,"h":4,"source":"` + col + `","query":{"aggregate":"count"}}]}`
		rec := dashPut(t, s, cookie, dash, body)
		if rec.Code != 400 {
			t.Fatalf("bar without groupBy: status %d, want 400", rec.Code)
		}
		if code := dashErrCode(t, rec); code != "dashboard_invalid" {
			t.Errorf("code = %q, want dashboard_invalid", code)
		}
		if reason := dashErrReason(t, rec); reason != "chart_needs_group_by" {
			t.Errorf("reason = %q, want chart_needs_group_by", reason)
		}
	})

	t.Run("duplicate widget ids", func(t *testing.T) {
		body := `{"widgets":[` +
			`{"id":"same","type":"metric","source":"` + col + `"},` +
			`{"id":"same","type":"metric","source":"` + col + `"}]}`
		rec := dashPut(t, s, cookie, dash, body)
		if rec.Code != 400 {
			t.Fatalf("duplicate ids: status %d, want 400", rec.Code)
		}
		if reason := dashErrReason(t, rec); reason != "widget_ids_duplicate" {
			t.Errorf("reason = %q, want widget_ids_duplicate", reason)
		}
	})

	t.Run("49 widgets", func(t *testing.T) {
		var b strings.Builder
		b.WriteString(`{"widgets":[`)
		for i := 0; i < 49; i++ {
			if i > 0 {
				b.WriteString(",")
			}
			fmt.Fprintf(&b, `{"id":"t%d","type":"text","text":"x"}`, i)
		}
		b.WriteString(`]}`)
		rec := dashPut(t, s, cookie, dash, b.String())
		if rec.Code != 400 {
			t.Fatalf("49 widgets: status %d, want 400", rec.Code)
		}
	})
}

func TestDashboardPutRejectsForeignSource(t *testing.T) {
	s := testServer(t)
	admin, cookie := signedIn(t, s, "admin@example.test")
	ws := s.firstWorkspaceOf(t, admin)
	dash := dashCreate(t, s, cookie, ws, "")

	// A collection in a second workspace the dashboard does not belong to.
	other := newID()
	if _, err := s.db.Exec(`INSERT INTO workspaces (id, name, created_at) VALUES (?, 'Other', ?)`, other, now()); err != nil {
		t.Fatalf("insert workspace: %v", err)
	}
	foreign := s.makeCollection(t, other, admin, "Elsewhere", `[]`)

	body := `{"widgets":[{"id":"w1","type":"metric","source":"` + foreign + `"}]}`
	rec := dashPut(t, s, cookie, dash, body)
	if rec.Code != 400 {
		t.Fatalf("foreign source: status %d, want 400: %s", rec.Code, rec.Body.String())
	}
	if code := dashErrCode(t, rec); code != "dashboard_source" {
		t.Errorf("code = %q, want dashboard_source", code)
	}
}

func TestDashboardViewerCannotWrite(t *testing.T) {
	s := testServer(t)
	admin, cookie := signedIn(t, s, "admin@example.test")
	ws := s.firstWorkspaceOf(t, admin)
	viewer, viewerCookie := signedIn(t, s, "viewer@example.test")
	s.addMember(t, ws, viewer, "viewer")
	dash := dashCreate(t, s, cookie, ws, "")

	if rec := dashGet(t, s, viewerCookie, dash); rec.Code != 200 {
		t.Errorf("viewer GET: status %d, want 200", rec.Code)
	}
	rec := dashPut(t, s, viewerCookie, dash, `{"widgets":[]}`)
	if rec.Code != 404 {
		t.Errorf("viewer PUT: status %d, want 404", rec.Code)
	}
}

func TestDashboardDuplicateRemapsSource(t *testing.T) {
	s := testServer(t)
	admin, cookie := signedIn(t, s, "admin@example.test")
	ws := s.firstWorkspaceOf(t, admin)

	parent := dashNewPage(t, s, cookie, map[string]any{"title": "Parent", "workspaceId": ws})
	col := s.makeCollection(t, ws, admin, "Tasks", `[{"id":"points","name":"Points","type":"number"}]`)
	if _, err := s.db.Exec(`UPDATE pages SET parent_id = ? WHERE id = ?`, parent, col); err != nil {
		t.Fatalf("move collection under parent: %v", err)
	}
	dash := dashCreate(t, s, cookie, ws, parent)
	body := `{"widgets":[{"id":"w1","type":"metric","source":"` + col + `"}]}`
	if rec := dashPut(t, s, cookie, dash, body); rec.Code != 200 {
		t.Fatalf("PUT widget: status %d: %s", rec.Code, rec.Body.String())
	}

	// Duplicating the parent copies the collection and the dashboard beneath
	// it. The copied dashboard must read the copied collection.
	newRoot, err := s.duplicatePage(parent, admin, false, false, "")
	if err != nil {
		t.Fatalf("duplicate parent: %v", err)
	}
	var newCol, newDash string
	if err := s.db.QueryRow(`SELECT id FROM pages WHERE parent_id = ? AND type = 'collection'`, newRoot).Scan(&newCol); err != nil {
		t.Fatalf("copied collection: %v", err)
	}
	if err := s.db.QueryRow(`SELECT id FROM pages WHERE parent_id = ? AND type = 'dashboard'`, newRoot).Scan(&newDash); err != nil {
		t.Fatalf("copied dashboard: %v", err)
	}
	ws2 := dashStoredWidgets(t, s, newDash)
	if len(ws2) != 1 {
		t.Fatalf("copied dashboard has %d widgets, want 1", len(ws2))
	}
	if ws2[0].Source != newCol {
		t.Errorf("copied widget source = %q, want the copied collection %q", ws2[0].Source, newCol)
	}
	if ws2[0].Source == col {
		t.Errorf("copied widget still points at the original collection %q", col)
	}

	// Duplicating the dashboard alone leaves its source where it was.
	solo, err := s.duplicatePage(dash, admin, false, false, "")
	if err != nil {
		t.Fatalf("duplicate dashboard: %v", err)
	}
	soloWidgets := dashStoredWidgets(t, s, solo)
	if len(soloWidgets) != 1 || soloWidgets[0].Source != col {
		t.Errorf("solo copy widgets = %+v, want source unchanged %q", soloWidgets, col)
	}
}

func TestDashboardExportImportRoundTrip(t *testing.T) {
	s := testServer(t)
	admin, cookie := signedIn(t, s, "admin@example.test")
	ws := s.firstWorkspaceOf(t, admin)
	col := s.makeCollection(t, ws, admin, "Tasks", `[{"id":"points","name":"Points","type":"number"}]`)
	s.makeRow(t, ws, admin, col, "A", `{"points":3}`)
	dash := dashCreate(t, s, cookie, ws, "")
	body := `{"widgets":[{"id":"w1","type":"metric","source":"` + col + `"}]}`
	if rec := dashPut(t, s, cookie, dash, body); rec.Code != 200 {
		t.Fatalf("PUT widget: status %d: %s", rec.Code, rec.Body.String())
	}

	rec := requestAs(t, s, cookie, "GET", "/api/workspaces/"+ws+"/export", "")
	if rec.Code != 200 {
		t.Fatalf("export: status %d: %s", rec.Code, rec.Body.String())
	}
	u := s.userByID(admin)
	if u == nil {
		t.Fatal("admin user not found")
	}
	res, err := s.importWorkspaceArchive(u, rec.Body.Bytes(), importOptions{})
	if err != nil {
		t.Fatalf("import: %v", err)
	}

	var newCol, newDash string
	if err := s.db.QueryRow(`SELECT id FROM pages WHERE workspace_id = ? AND type = 'collection'`, res.WorkspaceID).Scan(&newCol); err != nil {
		t.Fatalf("imported collection: %v", err)
	}
	if err := s.db.QueryRow(`SELECT id FROM pages WHERE workspace_id = ? AND type = 'dashboard'`, res.WorkspaceID).Scan(&newDash); err != nil {
		t.Fatalf("imported dashboard page: %v", err)
	}
	var rows int
	s.db.QueryRow(`SELECT COUNT(*) FROM dashboards WHERE page_id = ?`, newDash).Scan(&rows)
	if rows != 1 {
		t.Errorf("imported dashboards rows = %d, want 1", rows)
	}
	widgets := dashStoredWidgets(t, s, newDash)
	if len(widgets) != 1 {
		t.Fatalf("imported dashboard has %d widgets, want 1", len(widgets))
	}
	if widgets[0].Source != newCol {
		t.Errorf("imported widget source = %q, want the imported collection %q", widgets[0].Source, newCol)
	}
	if widgets[0].Source == col {
		t.Errorf("imported widget still points at the source workspace's collection %q", col)
	}
}

func TestDashboardTrashAndPurge(t *testing.T) {
	s := testServer(t)
	admin, cookie := signedIn(t, s, "admin@example.test")
	ws := s.firstWorkspaceOf(t, admin)
	dash := dashCreate(t, s, cookie, ws, "")

	if rec := requestAs(t, s, cookie, "DELETE", "/api/pages/"+dash, ""); rec.Code != 200 {
		t.Fatalf("trash dashboard: status %d: %s", rec.Code, rec.Body.String())
	}
	var trashed int
	s.db.QueryRow(`SELECT COUNT(*) FROM pages WHERE id = ? AND trashed_at IS NOT NULL`, dash).Scan(&trashed)
	if trashed != 1 {
		t.Fatalf("dashboard not in the trash after DELETE")
	}

	// A cutoff an hour ahead takes everything trashed so far, the same way the
	// retention tick does.
	cutoff := time.Now().UTC().Add(time.Hour).Format(time.RFC3339Nano)
	if _, err := s.PurgeTrashedBefore(cutoff); err != nil {
		t.Fatalf("purge: %v", err)
	}
	var pages, rows int
	s.db.QueryRow(`SELECT COUNT(*) FROM pages WHERE id = ?`, dash).Scan(&pages)
	s.db.QueryRow(`SELECT COUNT(*) FROM dashboards WHERE page_id = ?`, dash).Scan(&rows)
	if pages != 0 {
		t.Errorf("purged dashboard still has its pages row")
	}
	if rows != 0 {
		t.Errorf("purged dashboard left %d dashboards rows, want 0 (ON DELETE CASCADE)", rows)
	}
}
