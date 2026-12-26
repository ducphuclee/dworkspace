package server

import (
	"encoding/json"
	"strings"
	"testing"
)

// set_properties stored any key and any option value it was given and
// answered "Set 1 property" (Stockbook, 25/12). Measured on production: 20 of
// 58 databases carried properties outside their schema — Stockbook Tasks had
// priority "high" (options: urgent, normal, someday), keys like "title" and
// "\"deploy-env\"". None of it showed on a board, a filter or a view.
//
// Every MCP path that writes properties (set_properties, one row or many,
// create_rows, create_page with properties) now:
//
//   - maps a key or an option given by NAME to its id when it matches exactly
//     ONE property or option, case-insensitive — and nothing looser: "high" is
//     not "urgent";
//   - by default ("warn") still writes what it cannot match, but says so after
//     the usual answer, naming the key or value and the valid ones;
//   - with DWORKSPACE_STRICT_PROPS=1 ("enforce") refuses the whole call and
//     writes nothing.
//
// The browser's PATCH is not touched: it adds an option to the schema and
// sets it on the row in two separate requests.

const propsSchema = `[
	{"id":"status","name":"Status","type":"select","options":[{"id":"todo","name":"To do"},{"id":"done","name":"Done"}]},
	{"id":"priority","name":"Priority","type":"select","options":[{"id":"urgent","name":"Urgent"},{"id":"normal","name":"Normal"},{"id":"someday","name":"Someday"}]},
	{"id":"tags","name":"Tags","type":"multiselect","options":[{"id":"bug","name":"Bug"},{"id":"ux","name":"UX"}]},
	{"id":"owner","name":"Owner","type":"text"},
	{"id":"owner_2","name":"owner","type":"text"},
	{"id":"jira","name":"Jira","type":"text"}]`

type propsFixture struct {
	s     *Server
	u     *user
	ws    string
	db    string
	row   string
	token string
}

func newPropsFixture(t *testing.T) propsFixture {
	t.Helper()
	s := testServer(t)
	uid, _ := signedIn(t, s, "props-schema@example.test")
	ws := s.firstWorkspaceOf(t, uid)
	db := s.makeCollection(t, ws, uid, "Tasks", propsSchema)
	row := s.makePage(t, ws, uid, db, "A task", `{"status":"todo"}`)
	return propsFixture{s: s, ws: ws, db: db, row: row, token: proposalMCPToken(t, s, uid),
		u: &user{ID: uid, Name: "Agent", TokenScope: "write", TokenKind: tokenKindAPI}}
}

func (f propsFixture) props(t *testing.T, id string) map[string]any {
	t.Helper()
	var raw string
	f.s.db.QueryRow(`SELECT props FROM pages WHERE id = ?`, id).Scan(&raw)
	m := map[string]any{}
	json.Unmarshal([]byte(raw), &m)
	return m
}

// callMCP goes through the HTTP endpoint, so isError is what a client sees.
func (f propsFixture) callMCP(t *testing.T, name, args string) (text string, isError bool) {
	t.Helper()
	rec := mcpRequest(t, f.s, f.token, `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"`+name+`","arguments":`+args+`}}`)
	var body struct {
		Result struct {
			IsError bool `json:"isError"`
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
		} `json:"result"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("%s: %v %s", name, err, rec.Body)
	}
	for _, c := range body.Result.Content {
		text += c.Text
	}
	return text, body.Result.IsError
}

func TestSetPropertiesMapsAUniqueNameToItsID(t *testing.T) {
	t.Setenv("DWORKSPACE_STRICT_PROPS", "")
	f := newPropsFixture(t)
	out, isErr := f.callMCP(t, "set_properties", `{"page_id":"`+f.row+`","properties":{"STATUS":"done","Tags":["bug","ux"],"Jira":"SB-1"}}`)
	if isErr || out != "Set 3 properties on row "+f.row {
		t.Errorf("a clean write answered %v %q", isErr, out)
	}
	p := f.props(t, f.row)
	if p["status"] != "done" || p["jira"] != "SB-1" || p["STATUS"] != nil || p["Tags"] != nil {
		t.Errorf("names were not mapped to ids: %v", p)
	}
	if tags, _ := p["tags"].([]any); len(tags) != 2 {
		t.Errorf("tags: %v", p["tags"])
	}
	// Option NAMES map too ("Done" → done, "UX" → ux).
	f.callMCP(t, "set_properties", `{"page_id":"`+f.row+`","properties":{"status":"To do","tags":"UX"}}`)
	p = f.props(t, f.row)
	if p["status"] != "todo" {
		t.Errorf("option name not mapped: %v", p["status"])
	}
	if tags, _ := p["tags"].([]any); len(tags) != 1 || tags[0] != "ux" {
		t.Errorf("single multiselect value not mapped and wrapped: %v", p["tags"])
	}
}

func TestSetPropertiesWarnsAboutWhatItCannotMatch(t *testing.T) {
	t.Setenv("DWORKSPACE_STRICT_PROPS", "")
	f := newPropsFixture(t)
	out, isErr := f.callMCP(t, "set_properties", `{"page_id":"`+f.row+`","properties":{"priority":"high","\"deploy-env\"":"prod","OWNER":"Phúc","tags":["bug","nope"]}}`)
	// The answer a client reads is unchanged, and it is not an error.
	if isErr {
		t.Fatal("warn mode must not turn the answer into an error")
	}
	if !strings.HasPrefix(out, "Set 4 properties on row "+f.row) {
		t.Errorf("the usual answer must come first, unchanged: %q", out)
	}
	for _, want := range []string{
		`"high"`, "priority (Priority)", "urgent (Urgent)", "someday (Someday)", // not an option, and the valid ones
		`"\"deploy-env\""`, "status (Status)", "jira (Jira)", // unknown key, and the valid ones
		`"OWNER"`, "owner (Owner)", "owner_2 (owner)", // two matches: left alone
		`"nope"`, "bug (Bug)",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("the warning lacks %s:\n%s", want, out)
		}
	}
	// Written as given — warn mode changes the answer, not the data.
	p := f.props(t, f.row)
	if p["priority"] != "high" || p["\"deploy-env\""] != "prod" || p["OWNER"] != "Phúc" {
		t.Errorf("warn mode must still write as before: %v", p)
	}
	// No guessing by meaning.
	if p["priority"] == "urgent" {
		t.Error(`"high" was mapped to "urgent" by meaning`)
	}
	if tags, _ := p["tags"].([]any); len(tags) != 2 || tags[0] != "bug" || tags[1] != "nope" {
		t.Errorf("tags: %v", p["tags"])
	}
}

func TestEveryMCPPropertyWriteWarns(t *testing.T) {
	t.Setenv("DWORKSPACE_STRICT_PROPS", "")
	f := newPropsFixture(t)
	// Many rows in one set_properties.
	other := f.s.makePage(t, f.ws, f.u.ID, f.db, "Other", `{}`)
	out, isErr := f.callMCP(t, "set_properties", `{"updates":[{"page_id":"`+f.row+`","properties":{"status":"Done"}},{"page_id":"`+other+`","properties":{"priority":"low"}}]}`)
	if isErr || !strings.HasPrefix(out, "Updated properties on 2 row(s)") || !strings.Contains(out, other) || !strings.Contains(out, `"low"`) {
		t.Errorf("batch: %v %q", isErr, out)
	}
	if f.props(t, f.row)["status"] != "done" || f.props(t, other)["priority"] != "low" {
		t.Error("batch did not write")
	}
	// create_rows: the fields a client reads stay, the warnings come beside them.
	out, isErr = f.callMCP(t, "create_rows", `{"page_id":"`+f.db+`","workspace_id":"`+f.ws+`","rows":[{"title":"R1","properties":{"Status":"Done"}},{"title":"R2","properties":{"Prio":"urgent"}}]}`)
	var created struct {
		Created  int      `json:"created"`
		IDs      []string `json:"ids"`
		Warnings []string `json:"warnings"`
	}
	if err := json.Unmarshal([]byte(out), &created); err != nil || isErr {
		t.Fatalf("create_rows: %v %v %s", err, isErr, out)
	}
	if created.Created != 2 || len(created.IDs) != 2 || len(created.Warnings) != 1 || !strings.Contains(created.Warnings[0], `"Prio"`) {
		t.Errorf("create_rows answer: %s", out)
	}
	if f.props(t, created.IDs[0])["status"] != "done" {
		t.Errorf("create_rows did not map the name: %v", f.props(t, created.IDs[0]))
	}
	// create_page under the database (an admin, so it is created at once).
	out, isErr = f.callMCP(t, "create_page", `{"title":"R3","parent_id":"`+f.db+`","workspace_id":"`+f.ws+`","properties":{"Status":"Done","priority":"high"}}`)
	var page struct {
		PageID   string   `json:"pageId"`
		Warnings []string `json:"warnings"`
	}
	if err := json.Unmarshal([]byte(out), &page); err != nil || isErr || page.PageID == "" {
		t.Fatalf("create_page: %v %v %s", err, isErr, out)
	}
	if p := f.props(t, page.PageID); p["status"] != "done" || p["priority"] != "high" {
		t.Errorf("create_page props: %v", p)
	}
	if len(page.Warnings) != 1 || !strings.Contains(page.Warnings[0], `"high"`) {
		t.Errorf("create_page warnings: %v", page.Warnings)
	}
}

func TestStrictPropsRefusesTheWholeCall(t *testing.T) {
	t.Setenv("DWORKSPACE_STRICT_PROPS", "1")
	f := newPropsFixture(t)
	before := f.props(t, f.row)

	out, isErr := f.callMCP(t, "set_properties", `{"page_id":"`+f.row+`","properties":{"status":"done","priority":"high"}}`)
	if !isErr || !strings.Contains(out, `"high"`) || !strings.Contains(out, "urgent (Urgent)") || !strings.Contains(out, "nothing was changed") {
		t.Errorf("enforce: %v %q", isErr, out)
	}
	if after := f.props(t, f.row); after["status"] != before["status"] || after["priority"] != nil {
		t.Errorf("enforce wrote part of a refused call: %v", after)
	}
	// A clean call, names included, still goes through.
	if out, isErr := f.callMCP(t, "set_properties", `{"page_id":"`+f.row+`","properties":{"Status":"Done"}}`); isErr || out != "Set 1 property on row "+f.row {
		t.Errorf("enforce refused a clean call: %v %q", isErr, out)
	}

	// Many rows: one bad row, nothing written anywhere.
	other := f.s.makePage(t, f.ws, f.u.ID, f.db, "Other", `{}`)
	if _, isErr := f.callMCP(t, "set_properties", `{"updates":[{"page_id":"`+f.row+`","properties":{"jira":"SB-9"}},{"page_id":"`+other+`","properties":{"nope":"x"}}]}`); !isErr {
		t.Error("enforce: batch with a bad row was accepted")
	}
	if f.props(t, f.row)["jira"] != nil {
		t.Error("enforce: batch wrote the good row of a refused call")
	}

	// create_rows: one bad row, no row created.
	var n0, n1 int
	f.s.db.QueryRow(`SELECT COUNT(*) FROM pages WHERE parent_id = ?`, f.db).Scan(&n0)
	if _, isErr := f.callMCP(t, "create_rows", `{"page_id":"`+f.db+`","workspace_id":"`+f.ws+`","rows":[{"title":"Good","properties":{"status":"done"}},{"title":"Bad","properties":{"tags":["nope"]}}]}`); !isErr {
		t.Error("enforce: create_rows with a bad row was accepted")
	}
	f.s.db.QueryRow(`SELECT COUNT(*) FROM pages WHERE parent_id = ?`, f.db).Scan(&n1)
	if n1 != n0 {
		t.Errorf("enforce: create_rows created %d row(s) of a refused call", n1-n0)
	}

	// create_page: refused, nothing created.
	if _, isErr := f.callMCP(t, "create_page", `{"title":"Bad page","parent_id":"`+f.db+`","workspace_id":"`+f.ws+`","properties":{"Prio":"x"}}`); !isErr {
		t.Error("enforce: create_page with a bad property was accepted")
	}
	var pages int
	f.s.db.QueryRow(`SELECT COUNT(*) FROM pages WHERE title = 'Bad page'`).Scan(&pages)
	if pages != 0 {
		t.Error("enforce: create_page created the page anyway")
	}
}

// Cleaning up is removing what does not belong: {"title": null} has to work
// in enforce mode too, and {"Status": null} removes the stray "Status" key a
// past agent wrote, not the real status beside it. A null never maps by name.
func TestAStrayKeyCanBeRemoved(t *testing.T) {
	for _, strict := range []string{"", "1"} {
		t.Run("strict="+strict, func(t *testing.T) {
			t.Setenv("DWORKSPACE_STRICT_PROPS", strict)
			f := newPropsFixture(t)
			f.s.db.Exec(`UPDATE pages SET props = '{"status":"todo","Status":"Done","title":"x"}' WHERE id = ?`, f.row)
			out, isErr := f.callMCP(t, "set_properties", `{"page_id":"`+f.row+`","properties":{"Status":null,"title":null}}`)
			if isErr || out != "Set 2 properties on row "+f.row {
				t.Errorf("removing stray keys: %v %q", isErr, out)
			}
			if p := f.props(t, f.row); p["status"] != "todo" || p["Status"] != nil || p["title"] != nil {
				t.Errorf("after removing stray keys: %v", p)
			}
		})
	}
}
