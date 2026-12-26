package server

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// A member's agent proposes a new body for a task; then the task's status
// changes (the agent sets it, or somebody moves the card). Publishing the body
// used to be refused for good — "canonical page changed since this proposal was
// created" — so the body never landed: one of the ways the Stockbook task "did
// not update" (25/12). Now the header change is carried over, and only a real
// clash (both sides changed the same thing, or the body itself moved on) is
// still refused.

type rebaseFixture struct {
	s      *Server
	cookie string
	ws     string
	uid    string
	row    string
	agent  *user
}

func newRebaseFixture(t *testing.T, email string) rebaseFixture {
	t.Helper()
	s := testServer(t)
	uid, cookie := signedIn(t, s, email)
	ws := s.firstWorkspaceOf(t, uid)
	tasks := s.makeCollection(t, ws, uid, "Tasks", `[{"id":"status","name":"Status","type":"select","options":[{"id":"todo","name":"To do"},{"id":"done","name":"Done"}]},{"id":"jira","name":"Jira","type":"text"}]`)
	row := s.makePage(t, ws, uid, tasks, "A task", `{"jira":"SB-1","status":"todo"}`)
	s.demoteToMember(t, ws, uid)
	return rebaseFixture{s: s, cookie: cookie, ws: ws, uid: uid, row: row,
		agent: &user{ID: uid, Name: "Agent", TokenScope: "write", TokenKind: tokenKindAPI}}
}

func (f rebaseFixture) propose(t *testing.T, markdown string) string {
	t.Helper()
	out, err := callTool(t, f.s, f.agent, "write_content",
		`{"page_id":"`+f.row+`","workspace_id":"`+f.ws+`","mode":"replace","markdown":"`+markdown+`"}`)
	if err != nil || !strings.Contains(out, "awaiting human review") {
		t.Fatalf("propose: %v %s", err, out)
	}
	var pid string
	f.s.db.QueryRow(`SELECT id FROM page_change_proposals WHERE page_id = ? AND status = 'pending'`, f.row).Scan(&pid)
	return pid
}

func (f rebaseFixture) publish(t *testing.T, pid string) (int, string) {
	t.Helper()
	// Publishing is a person's act; the same account, as an admin, in the browser.
	f.s.db.Exec(`UPDATE workspace_members SET role = 'admin' WHERE workspace_id = ? AND user_id = ?`, f.ws, f.uid)
	defer f.s.db.Exec(`UPDATE workspace_members SET role = 'member' WHERE workspace_id = ? AND user_id = ?`, f.ws, f.uid)
	rec := proposalRequest(t, f.s, f.cookie, http.MethodPost, "/api/pages/"+f.row+"/proposals/"+pid+"/publish", `{}`)
	return rec.Code, rec.Body.String()
}

func (f rebaseFixture) stored(t *testing.T) (content, description string, props map[string]any) {
	t.Helper()
	var p string
	f.s.db.QueryRow(`SELECT content, description, props FROM pages WHERE id = ?`, f.row).Scan(&content, &description, &p)
	json.Unmarshal([]byte(p), &props)
	return
}

func TestATaskBodyProposalSurvivesAStatusChange(t *testing.T) {
	f := newRebaseFixture(t, "rebase-status@example.test")
	pid := f.propose(t, "The proposed body")
	// The task moves on: status set by the agent, description by somebody.
	if _, err := callTool(t, f.s, f.agent, "set_properties", `{"page_id":"`+f.row+`","properties":{"status":"done"}}`); err != nil {
		t.Fatal(err)
	}
	if _, err := callTool(t, f.s, f.agent, "update_page", `{"page_id":"`+f.row+`","description":"Set meanwhile"}`); err != nil {
		t.Fatal(err)
	}
	code, body := f.publish(t, pid)
	if code != 200 {
		t.Fatalf("publishing a body after a status change answered %d: %s", code, body)
	}
	content, desc, props := f.stored(t)
	if !strings.Contains(content, "The proposed body") {
		t.Errorf("the body did not land: %s", content)
	}
	// What changed meanwhile is kept, not rolled back to the proposal's copy.
	if props["status"] != "done" || props["jira"] != "SB-1" || desc != "Set meanwhile" {
		t.Errorf("publishing rolled the header back: props %v, description %q", props, desc)
	}
}

func TestATaskBodyProposalStillRefusesARealClash(t *testing.T) {
	// The body itself moved on since the proposal: a reviewer must see that.
	f := newRebaseFixture(t, "rebase-body@example.test")
	pid := f.propose(t, "The proposed body")
	f.s.db.Exec(`UPDATE workspace_members SET role = 'admin' WHERE workspace_id = ? AND user_id = ?`, f.ws, f.uid)
	if _, err := callTool(t, f.s, f.agent, "write_content", `{"page_id":"`+f.row+`","workspace_id":"`+f.ws+`","mode":"append","markdown":"Written meanwhile"}`); err != nil {
		t.Fatal(err)
	}
	f.s.db.Exec(`UPDATE workspace_members SET role = 'member' WHERE workspace_id = ? AND user_id = ?`, f.ws, f.uid)
	if code, body := f.publish(t, pid); code != http.StatusConflict {
		t.Errorf("a body that moved on was published over: %d %s", code, body)
	}
	if content, _, _ := f.stored(t); !strings.Contains(content, "Written meanwhile") || strings.Contains(content, "The proposed body") {
		t.Errorf("content after a refused publish: %s", content)
	}

	// A property the reviewer changed in the proposal that also changed on the
	// page: a clash too.
	g := newRebaseFixture(t, "rebase-prop@example.test")
	pid = g.propose(t, "Another body")
	g.s.db.Exec(`UPDATE page_change_proposals SET proposed_props = '{"jira":"SB-2","status":"todo"}' WHERE id = ?`, pid)
	if _, err := callTool(t, g.s, g.agent, "set_properties", `{"page_id":"`+g.row+`","properties":{"jira":"SB-3"}}`); err != nil {
		t.Fatal(err)
	}
	if code, body := g.publish(t, pid); code != http.StatusConflict {
		t.Errorf("a property changed on both sides was published: %d %s", code, body)
	}
	if _, _, props := g.stored(t); props["jira"] != "SB-3" {
		t.Errorf("jira after a refused publish: %v", props["jira"])
	}
}

func TestMergePropsThreeWay(t *testing.T) {
	cases := []struct {
		base, proposed, current, want string
		ok                            bool
	}{
		{`{"a":1}`, `{"a":1}`, `{"a":2}`, `{"a":2}`, true},                 // only the page changed
		{`{"a":1}`, `{"a":3}`, `{"a":1}`, `{"a":3}`, true},                 // only the proposal changed
		{`{"a":1}`, `{"a":3}`, `{"a":2}`, ``, false},                       // both, differently
		{`{"a":1}`, `{"a":3}`, `{"a":3}`, `{"a":3}`, true},                 // both, the same way
		{`{"a":1}`, `{"a":1}`, `{"a":1,"b":[1]}`, `{"a":1,"b":[1]}`, true}, // the page added a key
		{`{"a":1,"b":2}`, `{"a":1}`, `{"a":1,"b":2}`, `{"a":1}`, true},     // the proposal cleared one
		{`{"a":1}`, `{"a":1}`, `{}`, `{}`, true},                           // the page cleared one
	}
	for i, c := range cases {
		got, ok := mergePropsThreeWay(json.RawMessage(c.base), json.RawMessage(c.proposed), json.RawMessage(c.current))
		if ok != c.ok || (ok && string(got) != c.want) {
			t.Errorf("case %d: got %s %v, want %s %v", i, got, ok, c.want, c.ok)
		}
	}
}
