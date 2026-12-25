package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Every way the body or the description of a task (a database row) gets
// written, each read back twice: as the browser reads it (GET /api/pages) and
// as an agent reads it (get_page). Written while chasing "the task does not
// update — its description and body" (Stockbook, 25/12); the cause turned out
// to be the open page's stale header (page_meta_stale_test.go), and this pins
// down that the write paths themselves land.

func getPageJSON(t *testing.T, s *Server, cookie, id string) (content, description string) {
	t.Helper()
	rec := proposalRequest(t, s, cookie, http.MethodGet, "/api/pages/"+id, "")
	if rec.Code != 200 {
		t.Fatalf("GET page: %d %s", rec.Code, rec.Body)
	}
	var p struct {
		Content     json.RawMessage `json:"content"`
		Description string          `json:"description"`
	}
	json.Unmarshal(rec.Body.Bytes(), &p)
	return string(p.Content), p.Description
}

func TestEveryTaskBodyWriteReadsBack(t *testing.T) {
	s := testServer(t)
	uid, cookie := signedIn(t, s, "task-body@example.test")
	ws := s.firstWorkspaceOf(t, uid)
	tasks := s.makeCollection(t, ws, uid, "Tasks", `[{"id":"status","name":"Status","type":"select","options":[{"id":"todo","name":"To do"},{"id":"done","name":"Done"}]}]`)
	row := s.makePage(t, ws, uid, tasks, "A task", `{"status":"todo"}`)
	admin := &user{ID: uid, Name: "Agent", TokenScope: "write", TokenKind: tokenKindAPI}

	readBoth := func(want string) {
		t.Helper()
		content, _ := getPageJSON(t, s, cookie, row)
		if !strings.Contains(content, want) {
			t.Errorf("GET /api/pages lacks %q: %s", want, content)
		}
		md, err := callTool(t, s, admin, "get_page", `{"page_id":"`+row+`"}`)
		if err != nil || !strings.Contains(md, want) {
			t.Errorf("get_page lacks %q (%v): %s", want, err, md)
		}
	}

	// An admin's agent: all three modes apply at once.
	for _, step := range []struct{ mode, text string }{
		{"replace", "Replaced body"}, {"append", "Appended line"}, {"prepend", "Prepended line"},
	} {
		out, err := callTool(t, s, admin, "write_content",
			`{"page_id":"`+row+`","workspace_id":"`+ws+`","mode":"`+step.mode+`","markdown":"`+step.text+`"}`)
		if err != nil {
			t.Fatalf("write_content %s: %v", step.mode, err)
		}
		if step.mode == "replace" && !strings.Contains(out, "Applied directly") {
			t.Errorf("an admin's replace should say it was applied: %s", out)
		}
		readBoth(step.text)
	}

	// update_page description, read back both ways.
	if _, err := callTool(t, s, admin, "update_page", `{"page_id":"`+row+`","description":"Agent description"}`); err != nil {
		t.Fatalf("update_page: %v", err)
	}
	if _, d := getPageJSON(t, s, cookie, row); d != "Agent description" {
		t.Errorf("description after update_page: %q", d)
	}

	// The browser writing the body over REST: lands too.
	if rec := patchPage(t, s, cookie, row, `{"content":[{"id":"b1","type":"paragraph","props":{},"content":[{"type":"text","text":"Typed in the browser","styles":{}}],"children":[]}]}`); rec.Code != 200 {
		t.Fatalf("PATCH content: %d %s", rec.Code, rec.Body)
	}
	readBoth("Typed in the browser")
	// An API token may not PATCH the body directly — and says so instead of
	// pretending.
	tok := proposalMCPToken(t, s, uid)
	rec := httptestBearer(t, s, tok, http.MethodPatch, "/api/pages/"+row, `{"content":[]}`)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "proposal_required") {
		t.Errorf("a token's PATCH content answered %d %s", rec.Code, rec.Body)
	}

	// A member's agent: replace becomes a proposal, and the answer says the
	// page is unchanged — no false success.
	s.demoteToMember(t, ws, uid)
	member := &user{ID: uid, Name: "Agent", TokenScope: "write", TokenKind: tokenKindAPI}
	out, err := callTool(t, s, member, "write_content",
		`{"page_id":"`+row+`","workspace_id":"`+ws+`","mode":"replace","markdown":"Proposed body"}`)
	if err != nil {
		t.Fatalf("member replace: %v", err)
	}
	if !strings.Contains(out, "awaiting human review") || !strings.Contains(out, "unchanged") {
		t.Errorf("a member's replace must say it is not applied yet: %s", out)
	}
	if content, _ := getPageJSON(t, s, cookie, row); strings.Contains(content, "Proposed body") {
		t.Error("a proposal changed the page before anybody published it")
	}
	// A person publishes it: now it reads back.
	var pid string
	s.db.QueryRow(`SELECT id FROM page_change_proposals WHERE page_id = ? AND status = 'pending'`, row).Scan(&pid)
	s.db.Exec(`UPDATE workspace_members SET role = 'admin' WHERE workspace_id = ? AND user_id = ?`, ws, uid)
	if rec := proposalRequest(t, s, cookie, http.MethodPost, "/api/pages/"+row+"/proposals/"+pid+"/publish", `{}`); rec.Code != 200 {
		t.Fatalf("publish: %d %s", rec.Code, rec.Body)
	}
	readBoth("Proposed body")
}

func httptestBearer(t *testing.T, s *Server, token, method, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	s.ServeHTTP(rec, req)
	return rec
}
