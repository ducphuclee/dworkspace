package server

import (
	"encoding/json"
	"strings"
	"testing"
)

// The dashboard page type through MCP: creating one, reading it back, setting
// its widgets, refusing prose writes, the proposal path and the export. The REST
// side is in dashboards_test.go, and the numbers are in dashboard_query_test.go.

// mcpDashSetup gives an admin a workspace with a Tasks collection of three rows.
func mcpDashSetup(t *testing.T) (s *Server, u *user, cookie, ws, tasks string) {
	t.Helper()
	s = testServer(t)
	uid, cookie := signedIn(t, s, "mcp-dash@example.test")
	ws = s.firstWorkspaceOf(t, uid)
	tasks = s.makeCollection(t, ws, uid, "Tasks", `[{"id":"points","name":"Points","type":"number"}]`)
	for _, title := range []string{"Write", "Test", "Ship"} {
		s.makeRow(t, ws, uid, tasks, title, `{}`)
	}
	return s, &user{ID: uid, Name: "Test"}, cookie, ws, tasks
}

// mcpDashID reads the page id out of a "... with id <id> ..." answer.
func mcpDashID(t *testing.T, out string) string {
	t.Helper()
	const marker = "with id "
	i := strings.Index(out, marker)
	if i < 0 {
		t.Fatalf("no id in answer %q", out)
	}
	f := strings.Fields(out[i+len(marker):])
	if len(f) == 0 {
		t.Fatalf("no id in answer %q", out)
	}
	return f[0]
}

// mcpDashMake creates a dashboard titled Ops through create_page and returns its id.
func mcpDashMake(t *testing.T, s *Server, u *user, ws, widgets string) string {
	t.Helper()
	out, err := callTool(t, s, u, "create_page",
		`{"title":"Ops","type":"dashboard","workspace_id":"`+ws+`","widgets":`+widgets+`}`)
	if err != nil {
		t.Fatalf("create_page dashboard: %v", err)
	}
	return mcpDashID(t, out)
}

func mcpPageType(t *testing.T, s *Server, id string) string {
	t.Helper()
	var typ string
	if err := s.db.QueryRow(`SELECT type FROM pages WHERE id = ?`, id).Scan(&typ); err != nil {
		t.Fatalf("type of %s: %v", id, err)
	}
	return typ
}

func TestMCPCreateDashboardWithMetric(t *testing.T) {
	s, u, _, ws, tasks := mcpDashSetup(t)
	out, err := callTool(t, s, u, "create_page",
		`{"title":"Ops","type":"dashboard","workspace_id":"`+ws+`","widgets":[{"id":"w1","type":"metric","title":"Open tasks","source":"`+tasks+`"}]}`)
	if err != nil {
		t.Fatalf("create_page dashboard: %v", err)
	}
	id := mcpDashID(t, out)
	if typ := mcpPageType(t, s, id); typ != "dashboard" {
		t.Errorf("pages.type = %q, want dashboard", typ)
	}
	stored := dashStoredWidgets(t, s, id)
	if len(stored) != 1 {
		t.Fatalf("stored %d widgets, want 1", len(stored))
	}
	w := stored[0]
	if w.W != 4 || w.H != 2 || w.Query == nil || w.Query.Aggregate != "count" {
		t.Errorf("defaults not filled in: %+v", w)
	}
}

func TestMCPCreateDashboardRefusesBadWidget(t *testing.T) {
	s, u, _, ws, tasks := mcpDashSetup(t)
	// A bar chart needs a groupBy; without one the config is refused.
	_, err := callTool(t, s, u, "create_page",
		`{"title":"Bad","type":"dashboard","workspace_id":"`+ws+`","widgets":[{"id":"b1","type":"bar","title":"By status","source":"`+tasks+`"}]}`)
	if err == nil {
		t.Fatal("a bar without groupBy was accepted")
	}
	var pages int
	s.db.QueryRow(`SELECT COUNT(*) FROM pages WHERE title = 'Bad'`).Scan(&pages)
	if pages != 0 {
		t.Errorf("a refused dashboard left %d page rows behind", pages)
	}
}

func TestMCPCreateDashboardRefusesUnreadableSource(t *testing.T) {
	s, u, _, ws, _ := mcpDashSetup(t)
	// A collection in a second workspace the caller does not belong to.
	other := newID()
	if _, err := s.db.Exec(`INSERT INTO workspaces (id, name, created_at) VALUES (?, 'Other', ?)`, other, now()); err != nil {
		t.Fatalf("insert workspace: %v", err)
	}
	foreign := s.makeCollection(t, other, u.ID, "Elsewhere", `[]`)
	_, err := callTool(t, s, u, "create_page",
		`{"title":"Ops","type":"dashboard","workspace_id":"`+ws+`","widgets":[{"id":"w1","type":"metric","source":"`+foreign+`"}]}`)
	if err == nil || !strings.Contains(err.Error(), "not available") {
		t.Fatalf("foreign source: err = %v, want a not-available refusal", err)
	}
	var pages int
	s.db.QueryRow(`SELECT COUNT(*) FROM pages WHERE title = 'Ops'`).Scan(&pages)
	if pages != 0 {
		t.Errorf("a refused dashboard left %d page rows behind", pages)
	}
}

func TestMCPGetDashboardShowsWidgetsAndConfig(t *testing.T) {
	s, u, _, ws, tasks := mcpDashSetup(t)
	id := mcpDashMake(t, s, u, ws, `[{"id":"w1","type":"metric","title":"Open tasks","source":"`+tasks+`"}]`)
	out, err := callTool(t, s, u, "get_page", `{"page_id":"`+id+`"}`)
	if err != nil {
		t.Fatalf("get_page dashboard: %v", err)
	}
	for _, want := range []string{
		"Open tasks",       // the widget title
		"- Source: Tasks",  // the source collection title
		"- Value: 3",       // the current count of its three rows
		"## Configuration", // the section an agent edits from
		`"id": "w1"`,       // the widget id inside it
	} {
		if !strings.Contains(out, want) {
			t.Errorf("get_page output lacks %q:\n%s", want, out)
		}
	}
}

func TestMCPSetDashboardReplacesWidgets(t *testing.T) {
	s, u, _, ws, tasks := mcpDashSetup(t)
	id := mcpDashMake(t, s, u, ws, `[{"id":"w1","type":"metric","title":"Open tasks","source":"`+tasks+`"}]`)

	out, err := callTool(t, s, u, "set_dashboard",
		`{"page_id":"`+id+`","widgets":[{"id":"w1","type":"metric","title":"Open tasks","source":"`+tasks+`"},{"id":"t1","type":"text","title":"Note","text":"Hello"}]}`)
	if err != nil {
		t.Fatalf("set_dashboard: %v", err)
	}
	if !strings.Contains(out, "saved with 2 widgets") {
		t.Errorf("answer = %q, want the saved count", out)
	}
	if got := dashStoredWidgets(t, s, id); len(got) != 2 {
		t.Fatalf("stored %d widgets after the set, want 2", len(got))
	}

	// The list replaces: one widget sent leaves one stored.
	if _, err := callTool(t, s, u, "set_dashboard",
		`{"page_id":"`+id+`","widgets":[{"id":"t1","type":"text","title":"Note","text":"Only this"}]}`); err != nil {
		t.Fatalf("set_dashboard replace: %v", err)
	}
	if got := dashStoredWidgets(t, s, id); len(got) != 1 || got[0].ID != "t1" {
		t.Errorf("after replacing, stored widgets = %+v, want only t1", got)
	}

	doc := s.makePage(t, ws, u.ID, "", "Plain doc", `{}`)
	if _, err := callTool(t, s, u, "set_dashboard",
		`{"page_id":"`+doc+`","widgets":[]}`); err == nil || !strings.Contains(err.Error(), "not a dashboard") {
		t.Errorf("set_dashboard on a document: err = %v, want not a dashboard", err)
	}

	viewerID, _ := signedIn(t, s, "mcp-dash-viewer@example.test")
	s.addMember(t, ws, viewerID, "viewer")
	viewer := &user{ID: viewerID, Name: "Viewer"}
	if _, err := callTool(t, s, viewer, "set_dashboard",
		`{"page_id":"`+id+`","widgets":[]}`); err == nil || !strings.Contains(err.Error(), "not found") {
		t.Errorf("set_dashboard by a viewer: err = %v, want page not found", err)
	}
}

func TestMCPDashboardRefusesProse(t *testing.T) {
	s, u, _, ws, tasks := mcpDashSetup(t)
	id := mcpDashMake(t, s, u, ws, `[{"id":"w1","type":"metric","title":"Open tasks","source":"`+tasks+`"}]`)
	for name, args := range map[string]string{
		"write_content": `{"page_id":"` + id + `","markdown":"hello"}`,
		"insert_blocks": `{"page_id":"` + id + `","blocks":[{"type":"paragraph"}]}`,
		"proposals":     `{"page_id":"` + id + `","action":"create","markdown":"hello"}`,
	} {
		if _, err := callTool(t, s, u, name, args); err == nil || !strings.Contains(err.Error(), "set_dashboard") {
			t.Errorf("%s on a dashboard: err = %v, want a refusal naming set_dashboard", name, err)
		}
	}
	var content string
	if err := s.db.QueryRow(`SELECT content FROM pages WHERE id = ?`, id).Scan(&content); err != nil {
		t.Fatal(err)
	}
	if content != "[]" {
		t.Errorf("dashboard content = %s, want []", content)
	}
}

func TestMCPDashboardViaProposal(t *testing.T) {
	s, u, cookie, ws, _ := mcpDashSetup(t)
	p, err := s.createPageProposal(u, proposalInput{WorkspaceID: ws, Title: "Via proposal", Content: "[]", Type: "dashboard", Props: "{}"})
	if err != nil {
		t.Fatalf("create proposal: %v", err)
	}
	pub, err := s.publishPageChangeProposal("", p.ID, u)
	if err != nil {
		t.Fatalf("publish proposal: %v", err)
	}
	if typ := mcpPageType(t, s, pub.PageID); typ != "dashboard" {
		t.Fatalf("published page type = %q, want dashboard", typ)
	}
	// No config row yet: the defaults answer until something is saved.
	var rows int
	s.db.QueryRow(`SELECT COUNT(*) FROM dashboards WHERE page_id = ?`, pub.PageID).Scan(&rows)
	if rows != 0 {
		t.Fatalf("published dashboard has %d config rows, want 0", rows)
	}
	rec := dashGet(t, s, cookie, pub.PageID)
	if rec.Code != 200 {
		t.Fatalf("GET dashboard: status %d: %s", rec.Code, rec.Body.String())
	}
	var cfg dashboardConfig
	if err := json.Unmarshal(rec.Body.Bytes(), &cfg); err != nil {
		t.Fatalf("GET dashboard body: %v", err)
	}
	if len(cfg.Widgets) != 0 {
		t.Errorf("defaults have %d widgets, want 0", len(cfg.Widgets))
	}
	if rec := dashPut(t, s, cookie, pub.PageID, `{"widgets":[{"id":"t1","type":"text","title":"Note","text":"Hi"}]}`); rec.Code != 200 {
		t.Fatalf("PUT text widget: status %d: %s", rec.Code, rec.Body.String())
	}
	rec = dashGet(t, s, cookie, pub.PageID)
	if err := json.Unmarshal(rec.Body.Bytes(), &cfg); err != nil || len(cfg.Widgets) != 1 {
		t.Errorf("after PUT, widgets = %d (%v), want 1", len(cfg.Widgets), err)
	}

	// An unknown type stored on a proposal publishes as a plain document.
	bogus, err := s.createPageProposal(u, proposalInput{WorkspaceID: ws, Title: "Bogus type", Content: "[]", Type: "bogus", Props: "{}"})
	if err != nil {
		t.Fatalf("create bogus proposal: %v", err)
	}
	pub2, err := s.publishPageChangeProposal("", bogus.ID, u)
	if err != nil {
		t.Fatalf("publish bogus proposal: %v", err)
	}
	if typ := mcpPageType(t, s, pub2.PageID); typ != "doc" {
		t.Errorf("bogus type published as %q, want doc", typ)
	}
}

func TestMCPDashboardExports(t *testing.T) {
	s, u, cookie, ws, tasks := mcpDashSetup(t)
	id := mcpDashMake(t, s, u, ws, `[{"id":"w1","type":"metric","title":"Open tasks","source":"`+tasks+`"}]`)

	rec := requestAs(t, s, cookie, "GET", "/api/export/"+id, "")
	if rec.Code != 200 {
		t.Fatalf("export: status %d: %s", rec.Code, rec.Body.String())
	}
	md := rec.Body.String()
	for _, want := range []string{"# Ops", "Open tasks", "- Source: Tasks"} {
		if !strings.Contains(md, want) {
			t.Errorf("markdown export lacks %q:\n%s", want, md)
		}
	}

	rec = requestAs(t, s, cookie, "GET", "/api/export/"+id+"?format=html", "")
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "Open tasks") {
		t.Errorf("html export: status %d, lacks the widget title", rec.Code)
	}
}
