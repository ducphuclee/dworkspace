package server

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
)

// The numbers a dashboard shows, asked through POST /api/dashboards/{id}/query
// as a plain member and as the admin. The member is the one who must never
// count a row they cannot read, so most tests run as the member.

const dashTasksSchema = `[{"id":"status","name":"Status","type":"select","options":[{"id":"todo","name":"To do"},{"id":"done","name":"Done"}]},` +
	`{"id":"points","name":"Points","type":"number"},` +
	`{"id":"tags","name":"Tags","type":"multiselect"},` +
	`{"id":"due","name":"Due","type":"date"},` +
	`{"id":"ok","name":"OK","type":"checkbox"},` +
	`{"id":"calc","name":"Calc","type":"formula","formula":"{points}"}]`

type dashQueryFixture struct {
	s            *Server
	admin        string
	adminCookie  string
	member       string
	memberCookie string
	ws           string
	col          string // "Tasks", created by the member
	dash         string // dashboard created by the member
}

// newDashQueryFixture: rows A-D belong to the member, E is the admin's private
// row. The member should see 4 rows, the admin 5.
func newDashQueryFixture(t *testing.T) dashQueryFixture {
	t.Helper()
	s := testServer(t)
	admin, adminCookie := signedIn(t, s, "admin@example.test")
	member, memberCookie := signedIn(t, s, "member@example.test")
	ws := s.firstWorkspaceOf(t, admin)
	// A PLAIN member: an admin sees private rows by design.
	s.addMember(t, ws, member, "member")

	col := s.makeCollection(t, ws, member, "Tasks", dashTasksSchema)
	s.makeRow(t, ws, member, col, "A", `{"status":"todo","points":3,"tags":["x","y"],"due":"2026-11-02","ok":true}`)
	s.makeRow(t, ws, member, col, "B", `{"status":"todo","points":5,"tags":["x"],"due":"2026-11-20"}`)
	s.makeRow(t, ws, member, col, "C", `{"status":"done","points":10,"due":"2026-12-01"}`)
	s.makeRow(t, ws, member, col, "D", `{"status":"done"}`)
	secret := s.makeRow(t, ws, admin, col, "E", `{"status":"done","points":1000}`)
	if _, err := s.db.Exec(`UPDATE pages SET visibility = 'private' WHERE id = ?`, secret); err != nil {
		t.Fatalf("make E private: %v", err)
	}
	dash := dashCreate(t, s, memberCookie, ws, "")
	return dashQueryFixture{s: s, admin: admin, adminCookie: adminCookie, member: member,
		memberCookie: memberCookie, ws: ws, col: col, dash: dash}
}

// dashQuery posts the widgets (a JSON array) and decodes the results map.
func dashQuery(t *testing.T, s *Server, cookie, dash, widgets string) map[string]widgetResult {
	t.Helper()
	rec := requestAs(t, s, cookie, "POST", "/api/dashboards/"+dash+"/query", `{"widgets":`+widgets+`}`)
	if rec.Code != 200 {
		t.Fatalf("query: status %d: %s", rec.Code, rec.Body.String())
	}
	var out struct {
		Results map[string]widgetResult `json:"results"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("query body: %v: %s", err, rec.Body.String())
	}
	return out.Results
}

// dashValue checks a value result and returns it, or fails the test.
func dashValue(t *testing.T, res map[string]widgetResult, id string) widgetResult {
	t.Helper()
	r, ok := res[id]
	if !ok {
		t.Fatalf("no result for widget %q", id)
	}
	if r.Kind != "value" {
		t.Fatalf("widget %q kind = %q (error %q, %s), want value", id, r.Kind, r.Error, r.Message)
	}
	return r
}

// dashExpectValue asserts a value result is want (within a small tolerance).
func dashExpectValue(t *testing.T, res map[string]widgetResult, id string, want float64) {
	t.Helper()
	r := dashValue(t, res, id)
	if r.Value == nil {
		t.Errorf("widget %q value is nil, want %v", id, want)
		return
	}
	if math.Abs(*r.Value-want) > 1e-6 {
		t.Errorf("widget %q value = %v, want %v", id, *r.Value, want)
	}
}

// dashGroups returns the groups of a groups result, failing on any other kind.
func dashGroups(t *testing.T, res map[string]widgetResult, id string) widgetResult {
	t.Helper()
	r, ok := res[id]
	if !ok {
		t.Fatalf("no result for widget %q", id)
	}
	if r.Kind != "groups" {
		t.Fatalf("widget %q kind = %q (error %q, %s), want groups", id, r.Kind, r.Error, r.Message)
	}
	return r
}

// dashBucket finds the bucket with the given key.
func dashBucket(groups []groupBucket, key string) (groupBucket, bool) {
	for _, g := range groups {
		if g.Key == key {
			return g, true
		}
	}
	return groupBucket{}, false
}

// dashExpectError asserts a widget answered with an error code.
func dashExpectError(t *testing.T, res map[string]widgetResult, id, code string) {
	t.Helper()
	r, ok := res[id]
	if !ok {
		t.Errorf("no result for widget %q", id)
		return
	}
	if r.Kind != "error" || r.Error != code {
		t.Errorf("widget %q = kind %q error %q, want error %q", id, r.Kind, r.Error, code)
	}
}

// dashExpectIssue asserts an invalid widget carries the issue code the browser
// words, not only the generic "invalid" kind.
func dashExpectIssue(t *testing.T, res map[string]widgetResult, id, issue string) {
	t.Helper()
	r, ok := res[id]
	if !ok {
		t.Errorf("no result for widget %q", id)
		return
	}
	if r.Error != "invalid" || r.Code != issue {
		t.Errorf("widget %q = error %q code %q, want invalid %q", id, r.Error, r.Code, issue)
	}
	if r.Message == "" {
		t.Errorf("widget %q: invalid result has no English message", id)
	}
}

func TestDashboardCountDependsOnViewer(t *testing.T) {
	f := newDashQueryFixture(t)
	widgets := `[{"id":"all","type":"metric","source":"` + f.col + `"},` +
		`{"id":"done","type":"metric","source":"` + f.col + `","query":{"aggregate":"count","filters":[{"property":"status","op":"is","value":"done"}]}}]`

	res := dashQuery(t, f.s, f.memberCookie, f.dash, widgets)
	dashExpectValue(t, res, "all", 4)
	dashExpectValue(t, res, "done", 2)

	adminRes := dashQuery(t, f.s, f.adminCookie, f.dash, widgets)
	dashExpectValue(t, adminRes, "all", 5)
}

func TestDashboardSumsOverNumbers(t *testing.T) {
	f := newDashQueryFixture(t)
	metric := func(id, agg string) string {
		return `{"id":"` + id + `","type":"metric","source":"` + f.col + `","query":{"aggregate":"` + agg + `","property":"points"}}`
	}
	widgets := `[` + metric("sum", "sum") + `,` + metric("avg", "avg") + `,` + metric("min", "min") + `,` + metric("max", "max") + `]`
	res := dashQuery(t, f.s, f.memberCookie, f.dash, widgets)
	dashExpectValue(t, res, "sum", 18)
	dashExpectValue(t, res, "avg", 6)
	dashExpectValue(t, res, "min", 3)
	dashExpectValue(t, res, "max", 10)
	// Count is rows matched, and D matched but has no number.
	if got := res["sum"].Count; got != 4 {
		t.Errorf("sum count = %d, want 4 rows matched", got)
	}

	// Nothing matches: the aggregate has no value, so the field is absent.
	empty := `[{"id":"none","type":"metric","source":"` + f.col + `","query":{"aggregate":"sum","property":"points",` +
		`"filters":[{"property":"status","op":"is","value":"nothing"}]}}]`
	r := dashValue(t, dashQuery(t, f.s, f.memberCookie, f.dash, empty), "none")
	if r.Value != nil {
		t.Errorf("sum over no rows = %v, want no value", *r.Value)
	}
	if r.Count != 0 {
		t.Errorf("sum over no rows counted %d rows, want 0", r.Count)
	}
}

func TestDashboardBarBucketsByStatus(t *testing.T) {
	f := newDashQueryFixture(t)
	widgets := `[{"id":"b","type":"bar","source":"` + f.col + `","query":{"groupBy":"status"}}]`
	res := dashGroups(t, dashQuery(t, f.s, f.memberCookie, f.dash, widgets), "b")
	todo, ok1 := dashBucket(res.Groups, "todo")
	done, ok2 := dashBucket(res.Groups, "done")
	if !ok1 || todo.Count != 2 {
		t.Errorf("todo bucket = %+v, want count 2", todo)
	}
	if !ok2 || done.Count != 2 {
		t.Errorf("done bucket = %+v, want count 2", done)
	}
	// Equal counts tie, and ties sort by key, so "done" comes first.
	if len(res.Groups) == 0 || res.Groups[0].Key != "done" {
		t.Errorf("first bucket = %+v, want done", res.Groups)
	}

	sumWidgets := `[{"id":"b","type":"bar","source":"` + f.col + `","query":{"groupBy":"status","aggregate":"sum","property":"points"}}]`
	sumRes := dashGroups(t, dashQuery(t, f.s, f.memberCookie, f.dash, sumWidgets), "b")
	todoSum, _ := dashBucket(sumRes.Groups, "todo")
	doneSum, _ := dashBucket(sumRes.Groups, "done")
	if todoSum.Value == nil || *todoSum.Value != 8 {
		t.Errorf("todo sum = %v, want 8", todoSum.Value)
	}
	if doneSum.Value == nil || *doneSum.Value != 10 {
		t.Errorf("done sum = %v, want 10 (D has no points)", doneSum.Value)
	}
	if len(sumRes.Groups) == 0 || sumRes.Groups[0].Key != "done" {
		t.Errorf("sum sorted by value_desc: first bucket = %+v, want done (10 over 8)", sumRes.Groups)
	}
}

func TestDashboardMultiselectCountsOncePerValue(t *testing.T) {
	f := newDashQueryFixture(t)
	widgets := `[{"id":"t","type":"bar","source":"` + f.col + `","query":{"groupBy":"tags"}}]`
	res := dashGroups(t, dashQuery(t, f.s, f.memberCookie, f.dash, widgets), "t")
	// A is tagged x and y, B only x. The empty bucket holds C and D and is not
	// asserted here.
	if x, ok := dashBucket(res.Groups, "x"); !ok || x.Count != 2 {
		t.Errorf("tag x = %+v, want count 2", x)
	}
	if y, ok := dashBucket(res.Groups, "y"); !ok || y.Count != 1 {
		t.Errorf("tag y = %+v, want count 1", y)
	}
}

func TestDashboardDateBucketsByMonth(t *testing.T) {
	f := newDashQueryFixture(t)
	widgets := `[{"id":"l","type":"line","source":"` + f.col + `","query":{"groupBy":"due","bucket":"month"}}]`
	res := dashGroups(t, dashQuery(t, f.s, f.memberCookie, f.dash, widgets), "l")

	// The empty bucket (D has no due date) sorts first under key order, so the
	// dated buckets are picked out and checked in order.
	var dated []groupBucket
	for _, g := range res.Groups {
		if g.Key != "" {
			dated = append(dated, g)
		}
	}
	if len(dated) != 2 {
		t.Fatalf("dated buckets = %+v, want 2 (2026-11 and 2026-12)", dated)
	}
	if dated[0].Key != "2026-11" || dated[0].Count != 2 {
		t.Errorf("first dated bucket = %+v, want 2026-11 with count 2", dated[0])
	}
	if dated[1].Key != "2026-12" || dated[1].Count != 1 {
		t.Errorf("second dated bucket = %+v, want 2026-12 with count 1", dated[1])
	}
	if empty, ok := dashBucket(res.Groups, ""); !ok || empty.Count != 1 {
		t.Errorf("empty bucket = %+v, want count 1 (D)", empty)
	}
}

func TestDashboardCheckboxGroups(t *testing.T) {
	f := newDashQueryFixture(t)
	widgets := `[{"id":"p","type":"pie","source":"` + f.col + `","query":{"groupBy":"ok"}}]`
	res := dashGroups(t, dashQuery(t, f.s, f.memberCookie, f.dash, widgets), "p")
	if b, ok := dashBucket(res.Groups, "true"); !ok || b.Count != 1 {
		t.Errorf("checked bucket = %+v, want count 1", b)
	}
	if b, ok := dashBucket(res.Groups, "false"); !ok || b.Count != 3 {
		t.Errorf("unchecked bucket = %+v, want count 3", b)
	}
}

func TestDashboardGroupLimitTruncates(t *testing.T) {
	f := newDashQueryFixture(t)
	widgets := `[{"id":"b","type":"bar","source":"` + f.col + `","query":{"groupBy":"status","limit":1}}]`
	res := dashGroups(t, dashQuery(t, f.s, f.memberCookie, f.dash, widgets), "b")
	if len(res.Groups) != 1 {
		t.Errorf("groups = %d, want 1", len(res.Groups))
	}
	if !res.Truncated {
		t.Errorf("truncated = false, want true")
	}
}

func TestDashboardTableShowsRows(t *testing.T) {
	f := newDashQueryFixture(t)
	widgets := `[{"id":"t","type":"table","source":"` + f.col + `","query":{"columns":["status"]}}]`
	r, ok := dashQuery(t, f.s, f.memberCookie, f.dash, widgets)["t"]
	if !ok {
		t.Fatal("no result for the table widget")
	}
	if r.Kind != "rows" {
		t.Fatalf("kind = %q (error %q), want rows", r.Kind, r.Error)
	}
	if r.Total != 4 {
		t.Errorf("total = %d, want 4 for the member", r.Total)
	}
	if len(r.Rows) != 4 {
		t.Errorf("rows = %d, want 4", len(r.Rows))
	}
}

func TestDashboardSourcesFailClosed(t *testing.T) {
	const widgetID = "m"

	// The member answers "unavailable" and the body carries nothing about the
	// collection; the admin still gets the number.
	t.Run("collection under someone else's private page", func(t *testing.T) {
		f := newDashQueryFixture(t)
		priv := dashNewPage(t, f.s, f.adminCookie, map[string]any{"title": "Secret", "workspaceId": f.ws})
		if _, err := f.s.db.Exec(`UPDATE pages SET visibility = 'private' WHERE id = ?`, priv); err != nil {
			t.Fatalf("make page private: %v", err)
		}
		if _, err := f.s.db.Exec(`UPDATE pages SET parent_id = ? WHERE id = ?`, priv, f.col); err != nil {
			t.Fatalf("move collection: %v", err)
		}
		widgets := `[{"id":"` + widgetID + `","type":"metric","source":"` + f.col + `"}]`

		rec := requestAs(t, f.s, f.memberCookie, "POST", "/api/dashboards/"+f.dash+"/query", `{"widgets":`+widgets+`}`)
		if rec.Code != 200 {
			t.Fatalf("query: status %d: %s", rec.Code, rec.Body.String())
		}
		body := rec.Body.String()
		for _, leak := range []string{`"value"`, `"groups"`, `"rows"`, `"total"`, `"truncated"`} {
			if strings.Contains(body, leak) {
				t.Errorf("member response leaks %s: %s", leak, body)
			}
		}
		dashExpectError(t, map[string]widgetResult{widgetID: decodeDashResult(t, body, widgetID)}, widgetID, "unavailable")

		dashExpectValue(t, dashQuery(t, f.s, f.adminCookie, f.dash, widgets), widgetID, 5)
	})

	t.Run("collection in another workspace", func(t *testing.T) {
		f := newDashQueryFixture(t)
		other := newID()
		if _, err := f.s.db.Exec(`INSERT INTO workspaces (id, name, created_at) VALUES (?, 'Other', ?)`, other, now()); err != nil {
			t.Fatalf("insert workspace: %v", err)
		}
		foreign := f.s.makeCollection(t, other, f.admin, "Elsewhere", `[]`)
		widgets := `[{"id":"` + widgetID + `","type":"metric","source":"` + foreign + `"}]`
		dashExpectError(t, dashQuery(t, f.s, f.memberCookie, f.dash, widgets), widgetID, "unavailable")
	})

	t.Run("source does not exist", func(t *testing.T) {
		f := newDashQueryFixture(t)
		widgets := `[{"id":"` + widgetID + `","type":"metric","source":"` + newID() + `"}]`
		dashExpectError(t, dashQuery(t, f.s, f.memberCookie, f.dash, widgets), widgetID, "unavailable")
	})

	t.Run("trashed collection", func(t *testing.T) {
		f := newDashQueryFixture(t)
		if _, err := f.s.db.Exec(`UPDATE pages SET trashed_at = ? WHERE id = ?`, now(), f.col); err != nil {
			t.Fatalf("trash collection: %v", err)
		}
		widgets := `[{"id":"` + widgetID + `","type":"metric","source":"` + f.col + `"}]`
		dashExpectError(t, dashQuery(t, f.s, f.memberCookie, f.dash, widgets), widgetID, "unavailable")
	})
}

// decodeDashResult pulls one widget's result out of a raw query body.
func decodeDashResult(t *testing.T, body, id string) widgetResult {
	t.Helper()
	var out struct {
		Results map[string]widgetResult `json:"results"`
	}
	if err := json.Unmarshal([]byte(body), &out); err != nil {
		t.Fatalf("query body: %v: %s", err, body)
	}
	return out.Results[id]
}

func TestDashboardInvalidWidgetsAnswerAlone(t *testing.T) {
	f := newDashQueryFixture(t)
	widgets := `[` +
		`{"id":"calc","type":"metric","source":"` + f.col + `","query":{"aggregate":"sum","property":"calc"}},` +
		`{"id":"text","type":"metric","source":"` + f.col + `","query":{"aggregate":"sum","property":"status"}},` +
		`{"id":"bucket","type":"bar","source":"` + f.col + `","query":{"groupBy":"status","bucket":"month"}},` +
		`{"id":"unknown","type":"donut","source":"` + f.col + `"},` +
		`{"id":"ghostprop","type":"metric","source":"` + f.col + `","query":{"aggregate":"sum","property":"nope"}},` +
		`{"id":"ghostgroup","type":"bar","source":"` + f.col + `","query":{"groupBy":"nope"}},` +
		`{"id":"ok","type":"metric","source":"` + f.col + `"}]`
	res := dashQuery(t, f.s, f.memberCookie, f.dash, widgets)
	dashExpectError(t, res, "calc", "invalid")
	dashExpectError(t, res, "text", "invalid")
	dashExpectError(t, res, "bucket", "invalid")
	dashExpectError(t, res, "unknown", "invalid")
	dashExpectError(t, res, "ghostprop", "invalid")
	dashExpectError(t, res, "ghostgroup", "invalid")
	dashExpectIssue(t, res, "calc", "computed_not_aggregatable")
	dashExpectIssue(t, res, "text", "aggregate_needs_number")
	dashExpectIssue(t, res, "bucket", "bucket_needs_date")
	dashExpectIssue(t, res, "unknown", "widget_type_unknown")
	dashExpectIssue(t, res, "ghostprop", "property_unknown")
	dashExpectIssue(t, res, "ghostgroup", "group_by_unknown")
	// The valid widget in the same request still answers.
	dashExpectValue(t, res, "ok", 4)
}

func TestDashboardUnreadableDashboardIs404(t *testing.T) {
	f := newDashQueryFixture(t)
	priv := dashNewPage(t, f.s, f.adminCookie, map[string]any{"title": "Private", "workspaceId": f.ws})
	if _, err := f.s.db.Exec(`UPDATE pages SET visibility = 'private' WHERE id = ?`, priv); err != nil {
		t.Fatalf("make page private: %v", err)
	}
	hidden := dashCreate(t, f.s, f.adminCookie, f.ws, priv)
	rec := requestAs(t, f.s, f.memberCookie, "POST", "/api/dashboards/"+hidden+"/query",
		`{"widgets":[{"id":"m","type":"metric","source":"`+f.col+`"}]}`)
	if rec.Code != 404 {
		t.Errorf("member query on a private dashboard: status %d, want 404", rec.Code)
	}
}

func TestDashboardTextWidgetsGetNoResult(t *testing.T) {
	f := newDashQueryFixture(t)
	widgets := `[{"id":"txt","type":"text","text":"Hello"},{"id":"m","type":"metric","source":"` + f.col + `"}]`
	res := dashQuery(t, f.s, f.memberCookie, f.dash, widgets)
	if _, ok := res["txt"]; ok {
		t.Errorf("text widget has a result entry, want none")
	}
	dashExpectValue(t, res, "m", 4)
}
