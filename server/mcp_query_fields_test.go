package server

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

// query_rows could not choose its columns (Stockbook, 25/12): filtering the
// Tasks database by status with limit 500 answered 179k characters, another
// database 333k, past what an agent can take in one result. fields picks the
// properties a row carries (id and title always come along), and an answer
// that would still be too large is cut at a safe size with a next_offset and a
// note saying how to ask for less, instead of overflowing.

type queryAnswer struct {
	Rows       []map[string]any `json:"rows"`
	Total      int              `json:"total"`
	Truncated  bool             `json:"truncated"`
	Returned   int              `json:"returned"`
	NextOffset int              `json:"next_offset"`
	Warning    string           `json:"warning"`
}

func decodeQuery(t *testing.T, out string) (queryAnswer, int) {
	t.Helper()
	body := stripMarkers(out)
	var a queryAnswer
	if err := json.Unmarshal([]byte(body), &a); err != nil {
		t.Fatalf("answer is not JSON: %v\n%.400s", err, body)
	}
	return a, len([]rune(out))
}

func queryFixture(t *testing.T, rows int, noteLen int) (*Server, *user, string) {
	t.Helper()
	s := testServer(t)
	uid, _ := signedIn(t, s, "query-fields@example.test")
	ws := s.firstWorkspaceOf(t, uid)
	db := s.makeCollection(t, ws, uid, "Tasks", `[
		{"id":"status","name":"Status","type":"select","options":[{"id":"todo","name":"To do"},{"id":"done","name":"Done"}]},
		{"id":"jira","name":"Jira","type":"text"},
		{"id":"note","name":"Ghi chú","type":"text"},
		{"id":"owner","name":"Owner","type":"text"}]`)
	note := strings.Repeat("x", noteLen)
	tx, _ := s.db.Begin()
	for i := 0; i < rows; i++ {
		props := fmt.Sprintf(`{"status":"todo","jira":"SB-%d","note":%q,"owner":"Phúc"}`, i, note)
		if _, err := tx.Exec(`INSERT INTO pages (id, parent_id, title, icon, content, props, position, created_at, updated_at, workspace_id, owner_id, visibility)
			VALUES (?, ?, ?, '', '[]', ?, ?, ?, ?, ?, ?, 'workspace')`, newID(), db, fmt.Sprintf("Task %d", i), props, i, now(), now(), ws, uid); err != nil {
			t.Fatal(err)
		}
	}
	tx.Commit()
	return s, &user{ID: uid, Name: "Agent", TokenScope: "write", TokenKind: tokenKindAPI}, db
}

func TestQueryRowsReturnsOnlyTheFieldsAskedFor(t *testing.T) {
	s, u, db := queryFixture(t, 3, 2000)
	out, err := callTool(t, s, u, "query_rows", `{"page_id":"`+db+`","fields":["status","Jira"]}`)
	if err != nil {
		t.Fatalf("query_rows with fields: %v", err)
	}
	a, _ := decodeQuery(t, out)
	if len(a.Rows) != 3 {
		t.Fatalf("rows: %d", len(a.Rows))
	}
	for _, r := range a.Rows {
		if r["id"] == nil || r["title"] == nil {
			t.Errorf("id and title must always come along: %v", r)
		}
		props, _ := r["props"].(map[string]any)
		if props["status"] != "todo" || props["jira"] == nil {
			t.Errorf("asked-for fields missing (a name resolves to its id): %v", props)
		}
		if _, ok := props["note"]; ok {
			t.Errorf("a field nobody asked for came along: %v", props)
		}
		for _, k := range []string{"icon", "cover", "position", "tags"} {
			if _, ok := r[k]; ok {
				t.Errorf("%s came along without being asked for", k)
			}
		}
	}
	// Without fields the answer is as before.
	out, _ = callTool(t, s, u, "query_rows", `{"page_id":"`+db+`"}`)
	a, _ = decodeQuery(t, out)
	if props, _ := a.Rows[0]["props"].(map[string]any); props["note"] == nil {
		t.Error("without fields every property should come along")
	}
	// An unknown field is refused, naming what there is — not silently empty.
	_, err = callTool(t, s, u, "query_rows", `{"page_id":"`+db+`","fields":["stauts"]}`)
	if err == nil || !strings.Contains(err.Error(), "stauts") || !strings.Contains(err.Error(), "status") {
		t.Errorf("an unknown field: %v", err)
	}
}

func TestQueryRowsCutsAnAnswerTooLargeToRead(t *testing.T) {
	// 500 rows of ~1.2k characters each: ~600k without fields.
	s, u, db := queryFixture(t, 500, 1200)
	out, err := callTool(t, s, u, "query_rows", `{"page_id":"`+db+`","limit":500}`)
	if err != nil {
		t.Fatal(err)
	}
	a, size := decodeQuery(t, out)
	if size > queryRowsMaxChars+2000 {
		t.Errorf("the answer is %d characters, past the %d limit", size, queryRowsMaxChars)
	}
	if !a.Truncated || a.Returned != len(a.Rows) || a.Returned == 0 || a.NextOffset != a.Returned || a.Total != 500 {
		t.Errorf("a cut answer must say so: truncated=%v returned=%d rows=%d next=%d total=%d",
			a.Truncated, a.Returned, len(a.Rows), a.NextOffset, a.Total)
	}
	if !strings.Contains(a.Warning, "fields") || !strings.Contains(a.Warning, "offset") {
		t.Errorf("the note does not say how to ask for less: %q", a.Warning)
	}
	// The next page starts where the cut was.
	out, _ = callTool(t, s, u, "query_rows", fmt.Sprintf(`{"page_id":"%s","limit":500,"offset":%d}`, db, a.NextOffset))
	b, _ := decodeQuery(t, out)
	if len(b.Rows) == 0 || b.Rows[0]["title"] != fmt.Sprintf("Task %d", a.NextOffset) {
		t.Errorf("next_offset does not continue the list: %v", b.Rows[0]["title"])
	}

	// With fields the same 500 rows fit whole.
	out, _ = callTool(t, s, u, "query_rows", `{"page_id":"`+db+`","limit":500,"fields":["status","jira"]}`)
	c, size := decodeQuery(t, out)
	if c.Truncated || len(c.Rows) != 500 {
		t.Errorf("with fields: truncated=%v rows=%d (%d chars)", c.Truncated, len(c.Rows), size)
	}
}
