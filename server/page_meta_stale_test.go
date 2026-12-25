package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// Reported from the field (Stockbook, 25/12): "the task does not update — its
// description and body". Reproduced on a row page left open in a browser:
//
//  1. the row is open, its description reads "v1";
//  2. an agent sets the description to "v2" over MCP (update_page) and reads
//     "v2" back — the write landed;
//  3. the open page still shows "v1": nothing told it the page had changed;
//  4. the person edits the description there, and the browser saves its edit
//     of "v1" — the agent's "v2" is gone, also after a reload.
//
// Two things had to change. The server now names the page in an event when its
// metadata changes, so the open page can fetch it again; and a browser saving a
// text field says which value it was editing ("expect"), so a save made from a
// stale copy is refused instead of quietly winning.

func patchPage(t *testing.T, s *Server, cookie, id, body string) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPatch, "/api/pages/"+id, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Cookie", cookie)
	s.ServeHTTP(rec, req)
	return rec
}

func pageDescription(t *testing.T, s *Server, id string) string {
	t.Helper()
	var d string
	if err := s.db.QueryRow(`SELECT description FROM pages WHERE id = ?`, id).Scan(&d); err != nil {
		t.Fatalf("read description: %v", err)
	}
	return d
}

func TestAStaleBrowserCopyDoesNotOverwriteTheAgentsDescription(t *testing.T) {
	s := testServer(t)
	uid, cookie := signedIn(t, s, "stale-desc@example.test")
	ws := s.firstWorkspaceOf(t, uid)
	tasks := s.makeCollection(t, ws, uid, "Tasks", `[{"id":"status","name":"Status","type":"select","options":[{"id":"todo","name":"To do"}]}]`)
	row := s.makePage(t, ws, uid, tasks, "A task", `{"status":"todo"}`)

	// The browser writes v1 and keeps it on screen.
	if rec := patchPage(t, s, cookie, row, `{"description":"v1"}`); rec.Code != 200 {
		t.Fatalf("seed v1: %d %s", rec.Code, rec.Body)
	}
	// The agent writes v2 and reads it back.
	agent := &user{ID: uid, Name: "Agent", TokenScope: "write", TokenKind: tokenKindAPI}
	if _, err := callTool(t, s, agent, "update_page", `{"page_id":"`+row+`","description":"v2"}`); err != nil {
		t.Fatalf("update_page: %v", err)
	}
	if got := pageDescription(t, s, row); got != "v2" {
		t.Fatalf("after the agent: %q", got)
	}

	// The browser saves its edit of the v1 it still shows. That must not win.
	rec := patchPage(t, s, cookie, row, `{"description":"v1 edited","expect":{"description":"v1"}}`)
	if rec.Code != http.StatusConflict {
		t.Errorf("a save made from a stale copy answered %d, want 409: %s", rec.Code, rec.Body)
	}
	if got := pageDescription(t, s, row); got != "v2" {
		t.Errorf("the agent's description was overwritten by a stale copy: %q", got)
	}
	// The refusal hands back what is there now, so the page can show it.
	if rec.Code == http.StatusConflict {
		var body struct {
			Code    string `json:"code"`
			Current struct {
				Description string `json:"description"`
			} `json:"current"`
		}
		json.Unmarshal(rec.Body.Bytes(), &body)
		if body.Code != "stale_meta" || body.Current.Description != "v2" {
			t.Errorf("409 body = %s", rec.Body)
		}
	}

	// From the current copy the edit goes through, and reads back.
	if rec := patchPage(t, s, cookie, row, `{"description":"v3","expect":{"description":"v2"}}`); rec.Code != 200 {
		t.Fatalf("save from a current copy: %d %s", rec.Code, rec.Body)
	}
	if got := pageDescription(t, s, row); got != "v3" {
		t.Errorf("after a current save: %q", got)
	}
	// Callers that do not say what they expect (scripts, older clients) write
	// as before.
	if rec := patchPage(t, s, cookie, row, `{"description":"v4"}`); rec.Code != 200 {
		t.Fatalf("plain save: %d %s", rec.Code, rec.Body)
	}
	if got := pageDescription(t, s, row); got != "v4" {
		t.Errorf("after a plain save: %q", got)
	}
}

// The same guard for the title and the tags: both are edited in the same page
// header and saved by the same debounced call.
func TestAStaleBrowserCopyDoesNotOverwriteTitleOrTags(t *testing.T) {
	s := testServer(t)
	uid, cookie := signedIn(t, s, "stale-title@example.test")
	ws := s.firstWorkspaceOf(t, uid)
	row := s.makePage(t, ws, uid, "", "Old", `{}`)
	if rec := patchPage(t, s, cookie, row, `{"tags":["a"]}`); rec.Code != 200 {
		t.Fatalf("seed tags: %d", rec.Code)
	}
	agent := &user{ID: uid, Name: "Agent", TokenScope: "write", TokenKind: tokenKindAPI}
	if _, err := callTool(t, s, agent, "update_page", `{"page_id":"`+row+`","title":"New","tags":["b"]}`); err != nil {
		t.Fatalf("update_page: %v", err)
	}
	if rec := patchPage(t, s, cookie, row, `{"title":"Old!","expect":{"title":"Old"}}`); rec.Code != http.StatusConflict {
		t.Errorf("stale title save answered %d, want 409", rec.Code)
	}
	if rec := patchPage(t, s, cookie, row, `{"tags":["a","c"],"expect":{"tags":["a"]}}`); rec.Code != http.StatusConflict {
		t.Errorf("stale tags save answered %d, want 409", rec.Code)
	}
	var title, tags string
	s.db.QueryRow(`SELECT title, tags FROM pages WHERE id = ?`, row).Scan(&title, &tags)
	if title != "New" || tags != `["b"]` {
		t.Errorf("after stale saves: title %q tags %s", title, tags)
	}
	// Same tags in another order or spelling are the same tags.
	if rec := patchPage(t, s, cookie, row, `{"tags":["b","d"],"expect":{"tags":["#b"]}}`); rec.Code != 200 {
		t.Errorf("save from current tags answered %d: %s", rec.Code, rec.Body)
	}
}

// waitPageEvent drains ch until an event naming the page arrives.
func waitPageEvent(ch chan string, pageID string, d time.Duration) bool {
	deadline := time.After(d)
	for {
		select {
		case ev := <-ch:
			var msg struct{ Type, ID string }
			if json.Unmarshal([]byte(ev), &msg) == nil && msg.Type == "page" && msg.ID == pageID {
				return true
			}
		case <-deadline:
			return false
		}
	}
}

// An open page can only show an outside change if it hears about it. Every
// write that changes what the page header shows names the page to the
// members of its workspace — and to nobody else.
func TestEveryMetadataWriteNamesThePageToItsWorkspace(t *testing.T) {
	s := testServer(t)
	uid, cookie := signedIn(t, s, "page-event@example.test")
	ws := s.firstWorkspaceOf(t, uid)
	tasks := s.makeCollection(t, ws, uid, "Tasks", `[{"id":"status","name":"Status","type":"select","options":[{"id":"todo","name":"To do"},{"id":"done","name":"Done"}]}]`)
	row := s.makePage(t, ws, uid, tasks, "A task", `{"status":"todo"}`)
	outsider, _ := signedIn(t, s, "outsider@example.test")

	member := s.events.subscribe(uid)
	defer s.events.unsubscribe(member)
	stranger := s.events.subscribe(outsider)
	defer s.events.unsubscribe(stranger)

	agent := &user{ID: uid, Name: "Agent", TokenScope: "write", TokenKind: tokenKindAPI}
	steps := []struct {
		name string
		do   func() error
	}{
		{"update_page description", func() error {
			_, err := callTool(t, s, agent, "update_page", `{"page_id":"`+row+`","description":"from the agent"}`)
			return err
		}},
		{"set_properties", func() error {
			_, err := callTool(t, s, agent, "set_properties", `{"page_id":"`+row+`","properties":{"status":"done"}}`)
			return err
		}},
		{"write_content replace (admin, applied)", func() error {
			_, err := callTool(t, s, agent, "write_content", `{"page_id":"`+row+`","workspace_id":"`+ws+`","mode":"replace","markdown":"New body"}`)
			return err
		}},
		{"PATCH description from another tab", func() error {
			if rec := patchPage(t, s, cookie, row, `{"description":"from tab 2"}`); rec.Code != 200 {
				t.Fatalf("patch: %d %s", rec.Code, rec.Body)
			}
			return nil
		}},
	}
	for _, step := range steps {
		if err := step.do(); err != nil {
			t.Fatalf("%s: %v", step.name, err)
		}
		if !waitPageEvent(member, row, time.Second) {
			t.Errorf("%s: no page event reached the workspace member", step.name)
		}
	}
	if waitPageEvent(stranger, row, 100*time.Millisecond) {
		t.Error("an account outside the workspace heard which page changed")
	}
}
