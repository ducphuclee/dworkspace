package server

import (
	"strings"
	"testing"
)

// update_page with "description": "" did nothing and answered with an error
// ("nothing to update"), so an agent had no way to empty a description it had
// set: an empty string and a missing argument decoded to the same "". Icon and
// cover had the same cause. Sent empty now clears; not sent leaves the field
// alone, as before.
func TestUpdatePageEmptyClearsAndMissingKeeps(t *testing.T) {
	s := testServer(t)
	uid, _ := signedIn(t, s, "clear-meta@example.test")
	ws := s.firstWorkspaceOf(t, uid)
	tasks := s.makeCollection(t, ws, uid, "Tasks", `[{"id":"status","name":"Status","type":"select","options":[{"id":"todo","name":"To do"}]}]`)
	row := s.makePage(t, ws, uid, tasks, "A task", `{"status":"todo"}`)
	agent := &user{ID: uid, Name: "Agent", TokenScope: "write", TokenKind: tokenKindAPI}
	meta := func() (icon, cover, desc string) {
		t.Helper()
		s.db.QueryRow(`SELECT icon, cover, description FROM pages WHERE id = ?`, row).Scan(&icon, &cover, &desc)
		return
	}

	if _, err := callTool(t, s, agent, "update_page", `{"page_id":"`+row+`","description":"Mô tả","icon":"📌","cover":"gradient:linear-gradient(120deg,#a8edea,#5b86e5)"}`); err != nil {
		t.Fatalf("set: %v", err)
	}
	// Changing one field leaves the others: "not sent" is not "empty".
	if _, err := callTool(t, s, agent, "update_page", `{"page_id":"`+row+`","tags":["x"]}`); err != nil {
		t.Fatalf("tags: %v", err)
	}
	if icon, cover, desc := meta(); icon != "📌" || cover == "" || desc != "Mô tả" {
		t.Fatalf("a field that was not sent changed: %q %q %q", icon, cover, desc)
	}
	// null is "not sent" too.
	if _, err := callTool(t, s, agent, "update_page", `{"page_id":"`+row+`","description":null,"tags":["y"]}`); err != nil {
		t.Fatalf("null: %v", err)
	}
	if _, _, desc := meta(); desc != "Mô tả" {
		t.Fatalf("description null cleared it: %q", desc)
	}

	out, err := callTool(t, s, agent, "update_page", `{"page_id":"`+row+`","description":""}`)
	if err != nil {
		t.Fatalf(`description "": %v`, err)
	}
	if !strings.Contains(out, "description") {
		t.Errorf("the answer does not say what changed: %q", out)
	}
	if icon, cover, desc := meta(); desc != "" || icon != "📌" || cover == "" {
		t.Errorf(`description "" did not clear it alone: %q %q %q`, icon, cover, desc)
	}
	if _, err := callTool(t, s, agent, "update_page", `{"page_id":"`+row+`","icon":"","cover":""}`); err != nil {
		t.Fatalf(`icon/cover "": %v`, err)
	}
	if icon, cover, _ := meta(); icon != "" || cover != "" {
		t.Errorf(`icon/cover "" did not clear them: %q %q`, icon, cover)
	}
	// And it reads back empty where agents read it.
	got, err := callTool(t, s, agent, "get_page", `{"page_id":"`+row+`"}`)
	if err != nil || strings.Contains(got, "Mô tả") {
		t.Errorf("get_page still shows the old description: %v %s", err, got)
	}
}
