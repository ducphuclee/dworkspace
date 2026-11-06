package server

import (
	"encoding/json"
	"strings"
	"testing"
)

// Seven list_* tools became one list(kind:). The danger in every step of this
// consolidation is the same: a capability quietly disappears, and nobody
// notices because no error is ever raised — the tool simply is not offered any
// more. These tests are the guard against that, and they are the pattern the
// remaining steps should copy.

// Every kind the tool advertises must actually answer. A kind named in the
// description but missing from the switch would fail only at the moment an
// agent needed it.
func TestListAnswersEveryKindItOffers(t *testing.T) {
	s := testServer(t)
	uid, _ := signedIn(t, s, "list@example.test")
	u := &user{ID: uid}

	for _, kind := range listKinds {
		out, err := s.mcpList(u, kind, "", "", 0)
		if err != nil {
			t.Errorf("kind %q: %v", kind, err)
			continue
		}
		if strings.TrimSpace(out) == "" {
			t.Errorf("kind %q answered with nothing", kind)
		}
	}
	// Not every kind returns JSON — "pages" is a readable tree, deliberately, and
	// that predates the merge. Asserting a shape here would either be wrong or
	// force a change nobody asked for; asserting an ANSWER is what matters.
	if out, _ := s.mcpList(u, "workspaces", "", "", 0); !json.Valid([]byte(out)) {
		t.Error("workspaces should still be JSON")
	}
}

// The description, the error text and the switch have to agree. Four
// hand-written type lists disagreeing is exactly how "backrelation" stayed
// unusable for two releases.
func TestListKindsAgreeWithTheCatalogue(t *testing.T) {
	var tool map[string]any
	for _, entry := range mcpTools {
		if entry["name"] == "list" {
			tool = entry
		}
	}
	if tool == nil {
		t.Fatal("there is no list tool in the catalogue")
	}
	b, _ := json.Marshal(tool)
	for _, kind := range listKinds {
		if !strings.Contains(string(b), kind) {
			t.Errorf("kind %q is implemented but never offered to an agent", kind)
		}
	}
	// And the other way round: the seven tools it replaced must be gone, or the
	// catalogue grew instead of shrinking.
	for _, entry := range mcpTools {
		name, _ := entry["name"].(string)
		if strings.HasPrefix(name, "list_") {
			t.Errorf("%q is still in the catalogue — it should have folded into list(kind:)", name)
		}
	}
}

// A wrong kind must say what the right ones are. Silence here sends the agent
// looking for the mistake in its arguments instead of its vocabulary.
func TestListRefusesAnUnknownKindHelpfully(t *testing.T) {
	s := testServer(t)
	uid, _ := signedIn(t, s, "kind@example.test")
	u := &user{ID: uid}

	for _, bad := range []string{"", "page", "nonsense"} {
		_, err := s.mcpList(u, bad, "", "", 0)
		if err == nil {
			t.Errorf("kind %q should be refused", bad)
			continue
		}
		if !strings.Contains(err.Error(), "pages") || !strings.Contains(err.Error(), "cover_presets") {
			t.Errorf("kind %q: the error should list the valid kinds, says %q", bad, err)
		}
	}
}

// No description or error text may name a tool that no longer exists. This is
// the same defect class as get_graph promising to find orphans: an agent is
// told to call something that is not there, and only finds out by failing.
func TestNoToolNamesAVanishedListTool(t *testing.T) {
	gone := []string{"list_pages", "list_templates", "list_tags", "list_workspaces",
		"list_files", "list_users", "list_cover_presets"}
	b, err := json.Marshal(mcpTools)
	if err != nil {
		t.Fatalf("marshal catalogue: %v", err)
	}
	for _, name := range gone {
		if strings.Contains(string(b), name) {
			t.Errorf("the catalogue still tells agents to call %q", name)
		}
	}
}

// SPEC: wiki/mcp-tools.md § List — "workspace_id narrows **pages**, **templates**, **tags** and **files** to that workspace".
// workspace_id narrows the page tree and the templates, and without it every
// workspace gets a heading, so two databases of the same name in two
// workspaces can be told apart (#111).
func TestListPagesNarrowsToTheWorkspace(t *testing.T) {
	s := testServer(t)
	uid, _ := signedIn(t, s, "two-spaces@example.test")
	u := &user{ID: uid}
	a, b := makeWorkspace(t, s, uid), makeWorkspace(t, s, uid)
	ids := map[string]string{}
	templateIDs := map[string]string{}
	for _, ws := range []string{a, b} {
		ids[ws] = s.makePage(t, ws, uid, "", "Tasks", "{}")
		templateIDs[ws] = s.makePage(t, ws, uid, "", "Template", "{}")
		if _, err := s.db.Exec(`UPDATE pages SET is_template = 1 WHERE id = ?`, templateIDs[ws]); err != nil {
			t.Fatalf("mark template: %v", err)
		}
	}
	for ws, other := range map[string]string{a: b, b: a} {
		for _, kind := range []string{"pages", "templates"} {
			out, err := s.mcpList(u, kind, ws, "", 0)
			if err != nil {
				t.Fatalf("%s in %s: %v", kind, ws, err)
			}
			want, foreign := ids[ws], ids[other]
			if kind == "templates" {
				want, foreign = templateIDs[ws], templateIDs[other]
			}
			if !strings.Contains(out, want) || strings.Contains(out, foreign) {
				t.Errorf("%s with workspace_id %s:\n%s", kind, ws, out)
			}
		}
	}
	all, err := s.mcpList(u, "pages", "", "", 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, ws := range []string{a, b} {
		heading := "(workspace_id: " + ws + ")"
		headingAt := strings.Index(all, heading)
		if headingAt < 0 {
			t.Errorf("missing workspace heading for %s:\n%s", ws, all)
			continue
		}
		pageAt := strings.Index(all, "Tasks (id: "+ids[ws]+")")
		if pageAt < 0 {
			t.Errorf("missing page %s:\n%s", ids[ws], all)
			continue
		}
		end := len(all)
		for _, other := range []string{a, b} {
			if other == ws {
				continue
			}
			if next := strings.Index(all[headingAt+len(heading):], "(workspace_id: "+other+")"); next >= 0 {
				end = headingAt + len(heading) + next
			}
		}
		if pageAt <= headingAt || pageAt >= end {
			t.Errorf("page %s is not under workspace %s heading:\n%s", ids[ws], ws, all)
		}
	}
	for _, kind := range []string{"pages", "templates"} {
		if _, err := s.mcpList(u, kind, newID(), "", 0); err == nil {
			t.Errorf("%s accepted a workspace the caller is not a member of", kind)
		}
	}
	// SPEC: wiki/mcp-tools.md § List — "workspace_id narrows **pages**, **templates**, **tags** and **files** to that workspace".
	if _, err := s.mcpList(u, "pages", a, ids[b], 0); err == nil {
		t.Fatal("pages accepted an under page from outside the requested workspace")
	}
}
