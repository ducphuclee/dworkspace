package server

import (
	"encoding/json"
	"strings"
	"testing"
)

// The dashboard UX rules: empty buckets hidden on request, the "of" under a
// filtered metric, undated rows last in a sort, and the Markdown export naming
// filters and people. The fixture (newDashQueryFixture) is in
// dashboard_query_test.go.

func TestDashboardBarHideEmpty(t *testing.T) {
	f := newDashQueryFixture(t)
	// F has no status, so the bar has an "" bucket for the member.
	f.s.makeRow(t, f.ws, f.member, f.col, "F", `{"points":2}`)

	bar := func(id, extra string) string {
		return `{"id":"` + id + `","type":"bar","source":"` + f.col + `","query":{"groupBy":"status"` + extra + `}}`
	}
	widgets := `[` + bar("plain", "") + `,` +
		bar("hidden", `,"hideEmpty":true`) + `,` +
		bar("two", `,"hideEmpty":true,"limit":2`) + `,` +
		bar("one", `,"hideEmpty":true,"limit":1`) + `]`
	res := dashQuery(t, f.s, f.memberCookie, f.dash, widgets)

	if _, ok := dashBucket(dashGroups(t, res, "plain").Groups, ""); !ok {
		t.Error(`without hideEmpty the "" bucket is missing`)
	}

	hidden := dashGroups(t, res, "hidden")
	if _, ok := dashBucket(hidden.Groups, ""); ok {
		t.Errorf(`hideEmpty left the "" bucket in: %+v`, hidden.Groups)
	}
	if len(hidden.Groups) != 2 || hidden.Truncated {
		t.Errorf("hideEmpty groups = %+v truncated %v, want 2 buckets, not truncated", hidden.Groups, hidden.Truncated)
	}

	// Two real buckets fit in a limit of 2: the hidden "" bucket must not make
	// the answer look truncated.
	two := dashGroups(t, res, "two")
	if len(two.Groups) != 2 || two.Truncated {
		t.Errorf("limit 2 with hideEmpty = %+v truncated %v, want 2 buckets, not truncated", two.Groups, two.Truncated)
	}

	one := dashGroups(t, res, "one")
	if len(one.Groups) != 1 || !one.Truncated {
		t.Errorf("limit 1 with hideEmpty = %+v truncated %v, want 1 bucket, truncated", one.Groups, one.Truncated)
	}
}

func TestDashboardFilteredMetricReportsOf(t *testing.T) {
	f := newDashQueryFixture(t)
	done := `{"property":"status","op":"is","value":"done"}`
	widgets := `[{"id":"done","type":"metric","source":"` + f.col + `","query":{"filters":[` + done + `]}},` +
		`{"id":"all","type":"metric","source":"` + f.col + `"}]`

	// The member reads A-D (E is the admin's private row). Two of them are done.
	res := dashQuery(t, f.s, f.memberCookie, f.dash, widgets)
	dashExpectValue(t, res, "done", 2)
	if of := res["done"].Of; of != 4 {
		t.Errorf("member: filtered metric of = %d, want 4 (the unfiltered rows the member reads)", of)
	}
	dashExpectValue(t, res, "all", 4)
	if of := res["all"].Of; of != 0 {
		t.Errorf("unfiltered metric of = %d, want 0 (absent)", of)
	}

	// The admin reads E too: three done rows, five rows in all.
	adminRes := dashQuery(t, f.s, f.adminCookie, f.dash, widgets)
	dashExpectValue(t, adminRes, "done", 3)
	if of := adminRes["done"].Of; of != 5 {
		t.Errorf("admin: filtered metric of = %d, want 5", of)
	}
}

// uxTitles is the title of each row, in order.
func uxTitles(rows []map[string]any) []string {
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		title, _ := r["title"].(string)
		out = append(out, title)
	}
	return out
}

// uxExpectUndatedLast checks the first titles come in order and the last two
// are the undated rows D and F, in either order.
func uxExpectUndatedLast(t *testing.T, label string, got []string, first ...string) {
	t.Helper()
	if len(got) != 5 {
		t.Fatalf("%s: rows %v, want 5", label, got)
	}
	for i, want := range first {
		if got[i] != want {
			t.Errorf("%s: rows %v, want %v first", label, got, first)
			return
		}
	}
	if !((got[3] == "D" && got[4] == "F") || (got[3] == "F" && got[4] == "D")) {
		t.Errorf("%s: rows %v, want the undated D and F last", label, got)
	}
}

func TestDashboardSortPutsUndatedRowsLast(t *testing.T) {
	f := newDashQueryFixture(t)
	// F holds an empty date, the other way a row can be undated.
	f.s.makeRow(t, f.ws, f.member, f.col, "F", `{"status":"todo","due":""}`)

	table := func(id, sort string) string {
		return `{"id":"` + id + `","type":"table","source":"` + f.col + `","query":{"sort":"` + sort + `","limit":10}}`
	}
	res := dashQuery(t, f.s, f.memberCookie, f.dash, `[`+table("asc", "due:asc")+`,`+table("desc", "due:desc")+`]`)
	for _, id := range []string{"asc", "desc"} {
		if res[id].Kind != "rows" {
			t.Fatalf("table %s kind = %q (%s), want rows", id, res[id].Kind, res[id].Message)
		}
	}
	uxExpectUndatedLast(t, "table due:asc", uxTitles(res["asc"].Rows), "A", "B", "C")
	uxExpectUndatedLast(t, "table due:desc", uxTitles(res["desc"].Rows), "C", "B", "A")

	// The same order from the rows endpoint.
	rec := requestAs(t, f.s, f.memberCookie, "GET", "/api/collections/"+f.col+"/rows?sort=due:asc", "")
	if rec.Code != 200 {
		t.Fatalf("rows: status %d: %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Rows []map[string]any `json:"rows"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("rows body: %v: %s", err, rec.Body.String())
	}
	uxExpectUndatedLast(t, "rows?sort=due:asc", uxTitles(body.Rows), "A", "B", "C")
}

func TestDashboardExportNamesFiltersAndPeople(t *testing.T) {
	f := newDashQueryFixture(t)
	if _, err := f.s.db.Exec(`UPDATE users SET name = 'Ada Lovelace' WHERE id = ?`, f.member); err != nil {
		t.Fatalf("name the member: %v", err)
	}
	tickets := f.s.makeCollection(t, f.ws, f.member, "Tickets",
		`[{"id":"owner","name":"Owner","type":"person"},{"id":"status","name":"Status","type":"select","options":[{"id":"done","name":"Done"}]}]`)
	f.s.makeRow(t, f.ws, f.member, tickets, "T1", `{"owner":"`+f.member+`","status":"done"}`)

	dash := dashCreate(t, f.s, f.memberCookie, f.ws, "")
	widgets := `[` +
		`{"id":"open","type":"metric","title":"Open","source":"` + f.col + `","query":{"filters":[{"property":"status","op":"is_not","value":"done"}]}},` +
		`{"id":"mine","type":"metric","title":"Mine","source":"` + tickets + `","query":{"filters":[{"property":"owner","op":"is","value":"` + f.member + `"}]}},` +
		`{"id":"byOwner","type":"bar","title":"By owner","source":"` + tickets + `","query":{"groupBy":"owner"}}` +
		`]`
	if rec := dashPut(t, f.s, f.memberCookie, dash, `{"widgets":`+widgets+`}`); rec.Code != 200 {
		t.Fatalf("PUT widgets: status %d: %s", rec.Code, rec.Body.String())
	}

	rec := requestAs(t, f.s, f.memberCookie, "GET", "/api/export/"+dash, "")
	if rec.Code != 200 {
		t.Fatalf("export: status %d: %s", rec.Code, rec.Body.String())
	}
	md := rec.Body.String()
	for _, want := range []string{"Status is not Done", "Owner is Ada Lovelace", "Ada Lovelace"} {
		if !strings.Contains(md, want) {
			t.Errorf("export lacks %q:\n%s", want, md)
		}
	}
	if strings.Contains(md, f.member) {
		t.Errorf("export shows the raw user id %q:\n%s", f.member, md)
	}
}
