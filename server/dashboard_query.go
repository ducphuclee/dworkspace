package server

import (
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"time"
)

// groupBucket is one row of a bar, line or pie widget: the raw key of the
// bucket, the aggregate over its rows and how many rows fell in it.
type groupBucket struct {
	Key   string   `json:"key"`   // raw stored value ("" = no value), date bucket "2026-11"
	Value *float64 `json:"value"` // aggregate over the bucket; null when nothing to aggregate
	Count int      `json:"count"` // rows in the bucket
}

// widgetResult is the answer to one widget. Error results carry a code the
// interface turns into a sentence; the server never sends prose for them
// except Message on invalid.
type widgetResult struct {
	Kind      string           `json:"kind"`            // value|groups|rows|error
	Value     *float64         `json:"value,omitempty"` // kind value (nil → JSON omitted → UI shows "—")
	Count     int              `json:"count"`           // value/groups: rows matched
	Of        int              `json:"of,omitempty"`    // value with filters: rows of the source without them
	Groups    []groupBucket    `json:"groups,omitempty"`
	Truncated bool             `json:"truncated,omitempty"` // more buckets than Limit
	Rows      []map[string]any `json:"rows,omitempty"`      // kind rows, as collectionRowsQuery returns them
	Total     int              `json:"total,omitempty"`
	Error     string           `json:"error,omitempty"`   // unavailable|invalid|timeout|failed
	Code      string           `json:"code,omitempty"`    // invalid: which rule broke (see dashIssue)
	Params    map[string]any   `json:"params,omitempty"`  // invalid: the values the message needs
	Message   string           `json:"message,omitempty"` // English detail for invalid
}

// computedPropTypes cannot be summed or grouped in SQL: their value is worked
// out after the rows are read (see computeDerived).
var computedPropTypes = map[string]bool{
	"formula": true, "rollup": true, "relation": true,
	"backrelation": true, "checklist": true, "lastActivity": true,
}

// groupablePropTypes are the property types a bar, line or pie can split by.
var groupablePropTypes = map[string]bool{
	"select": true, "multiselect": true, "person": true, "checkbox": true,
	"text": true, "url": true, "date": true, "number": true,
}

// aggregateWidget answers one widget from its source collection. Every
// number is computed here, per request, for the viewer: nothing is cached.
// The caller has already checked that the viewer may read the source.
func (s *Server) aggregateWidget(ctx context.Context, u *user, w dashboardWidget, today time.Time) widgetResult {
	if ctx.Err() != nil {
		return widgetResult{Kind: "error", Error: "timeout"}
	}
	q := w.Query
	if q == nil {
		q = &widgetQuery{}
	}
	schema, _, err := s.loadCollection(w.Source)
	if err != nil {
		return widgetResult{Kind: "error", Error: "unavailable"}
	}
	types := map[string]string{}
	for _, p := range schema {
		id, _ := p["id"].(string)
		t, _ := p["type"].(string)
		types[id] = t
	}

	agg := q.Aggregate
	if agg == "" {
		agg = "count"
	}
	// A stored id the schema no longer has (a renamed or deleted property)
	// is named, not silently counted as an empty column.
	if q.Property != "" {
		if _, ok := types[q.Property]; !ok {
			return invalidResult("property_unknown", "This collection has no property "+q.Property+".", map[string]any{"property": q.Property})
		}
	}
	if q.GroupBy != "" {
		if _, ok := types[q.GroupBy]; !ok {
			return invalidResult("group_by_unknown", "This collection has no property "+q.GroupBy+" to group by.", map[string]any{"property": q.GroupBy})
		}
	}
	if agg != "count" {
		t := types[q.Property]
		switch {
		case computedPropTypes[t]:
			return invalidResult("computed_not_aggregatable", "Computed properties (formula, rollup, relation) cannot be aggregated yet.", nil)
		case t != "number":
			return invalidResult("aggregate_needs_number", aggLabel(agg)+" needs a number property.", map[string]any{"aggregate": agg})
		}
	}

	// Filters go through the same path as the table, so a widget and a
	// database view with the same conditions count the same rows.
	flat := make([]rowFilter, 0, len(q.Filters))
	for _, f := range q.Filters {
		flat = append(flat, f.rowFilter())
	}
	groups := make([][]rowFilter, 0, len(q.FilterGroups))
	for _, g := range q.FilterGroups {
		conds := make([]rowFilter, 0, len(g))
		for _, f := range g {
			conds = append(conds, f.rowFilter())
		}
		groups = append(groups, conds)
	}

	if w.Type == "table" {
		limit := q.Limit
		if limit <= 0 {
			limit = defaultTableLimit
		}
		list, total, err := s.collectionRowsQuery(u, w.Source, flat, groups, q.Sort, limit, 0, today)
		if err != nil {
			return failedResult(ctx)
		}
		return widgetResult{Kind: "rows", Rows: list, Total: total}
	}

	where, args := s.collectionWhere(u, w.Source, flat, groups, today)

	if w.Type == "metric" || q.GroupBy == "" {
		var n int
		var v sql.NullFloat64
		row := s.db.QueryRowContext(ctx, `SELECT COUNT(*), `+aggExpr(agg, "props", q.Property)+` FROM pages WHERE `+where, args...)
		if err := row.Scan(&n, &v); err != nil {
			return failedResult(ctx)
		}
		res := widgetResult{Kind: "value", Count: n}
		if v.Valid {
			res.Value = &v.Float64
		}
		res.Of = s.unfilteredCount(ctx, u, w.Source, where, today)
		return res
	}

	gt := types[q.GroupBy]
	if !groupablePropTypes[gt] {
		return invalidResult("group_by_type", "Group by needs a property of type select, multiselect, person, checkbox, text, url, date or number.", nil)
	}
	if q.Bucket != "" && gt != "date" {
		return invalidResult("bucket_needs_date", "Buckets apply to date properties only.", nil)
	}
	limit := q.Limit
	if limit <= 0 {
		limit = defaultGroupLimit
	}
	if limit > maxGroupLimit {
		limit = maxGroupLimit
	}

	// Grouping reads from a subquery so the WHERE never meets json_each's
	// columns: the outer query only sees src.props and je.
	from := "(SELECT props FROM pages WHERE " + where + ") AS src"
	keyExpr := groupKeyExpr(gt, q.GroupBy, q.Bucket)
	many := gt == "multiselect" || gt == "person"
	if many {
		g := "'$." + q.GroupBy + "'"
		from += ", json_each(CASE WHEN json_type(src.props," + g + ") = 'array' THEN json_extract(src.props," + g +
			") ELSE json_array(json_extract(src.props," + g + ")) END) AS je"
	}

	var n int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM pages WHERE `+where, args...).Scan(&n); err != nil {
		return failedResult(ctx)
	}

	// HideEmpty drops the "" bucket before LIMIT, so the limit and Truncated
	// count only the buckets that are shown.
	having := ""
	if q.HideEmpty {
		having = " HAVING gk != ''"
	}
	order := groupOrder(gt, q.Sort)
	query := `SELECT ` + keyExpr + ` AS gk, COUNT(*) AS cnt, ` + aggExpr(agg, "src.props", q.Property) + ` AS agg FROM ` + from +
		` GROUP BY gk` + having + ` ORDER BY ` + order + ` LIMIT ?`
	rows, err := s.db.QueryContext(ctx, query, append(args, limit+1)...)
	if err != nil {
		return failedResult(ctx)
	}
	groupsOut := []groupBucket{}
	for rows.Next() {
		var key string
		var cnt int
		var v sql.NullFloat64
		if err := rows.Scan(&key, &cnt, &v); err != nil {
			rows.Close()
			return failedResult(ctx)
		}
		b := groupBucket{Key: key, Count: cnt}
		if v.Valid {
			b.Value = &v.Float64
		}
		groupsOut = append(groupsOut, b)
	}
	// Read to the end before the next statement; the connection is shared.
	if err := rows.Err(); err != nil {
		rows.Close()
		return failedResult(ctx)
	}
	rows.Close()

	res := widgetResult{Kind: "groups", Count: n, Groups: groupsOut}
	if len(groupsOut) > limit {
		res.Truncated = true
		res.Groups = groupsOut[:limit]
	}
	return res
}

// unfilteredCount is the row count of src for u without the widget's filters,
// the "of" under a filtered metric. where is the widget's own WHERE; when it
// equals the bare one, no filter reached the SQL and the answer is 0 (absent).
// A failed count is 0 too: the metric still shows its value.
func (s *Server) unfilteredCount(ctx context.Context, u *user, src, where string, today time.Time) int {
	base, baseArgs := s.collectionWhere(u, src, nil, nil, today)
	if base == where {
		return 0
	}
	var n int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM pages WHERE `+base, baseArgs...).Scan(&n); err != nil {
		return 0
	}
	return n
}

// valueExpr is the number a row contributes to sum/avg/min/max: the property
// when it holds a number, NULL otherwise. The SQL aggregates skip NULLs, so
// a row without a number does not count as zero.
func valueExpr(col, prop string) string {
	ex := "json_extract(" + col + ",'$." + prop + "')"
	return "CASE WHEN json_type(" + col + ",'$." + prop + "') IN ('integer','real') THEN " + ex + " END"
}

// aggExpr is the SQL aggregate for one widget: COUNT(*) for count, otherwise
// the function over valueExpr. col is the JSON column the row is read from.
func aggExpr(agg, col, prop string) string {
	switch agg {
	case "sum":
		return "SUM(" + valueExpr(col, prop) + ")"
	case "avg":
		return "AVG(" + valueExpr(col, prop) + ")"
	case "min":
		return "MIN(" + valueExpr(col, prop) + ")"
	case "max":
		return "MAX(" + valueExpr(col, prop) + ")"
	}
	return "COUNT(*)"
}

func aggLabel(agg string) string {
	switch agg {
	case "sum":
		return "Sum"
	case "avg":
		return "Average"
	case "min":
		return "Minimum"
	}
	return "Maximum"
}

// groupKeyExpr is the bucket a row falls in. Multiselect and person values
// are read one by one from je, so a row lands in every bucket it names.
func groupKeyExpr(typ, prop, bucket string) string {
	ex := "json_extract(src.props,'$." + prop + "')"
	switch typ {
	case "checkbox":
		return "CASE WHEN json_type(src.props,'$." + prop + "') = 'true' THEN 'true' ELSE 'false' END"
	case "date":
		n := 10
		switch bucket {
		case "month":
			n = 7
		case "year":
			n = 4
		}
		return fmt.Sprintf("COALESCE(substr(%s, 1, %d), '')", ex, n)
	case "multiselect", "person":
		return "COALESCE(CAST(je.value AS TEXT), '')"
	}
	return "COALESCE(CAST(" + ex + " AS TEXT), '')"
}

// groupOrder is the ORDER BY for buckets. Buckets without a value sort last
// when ordering by value, so an empty bucket never tops a ranking.
func groupOrder(typ, sortParam string) string {
	if sortParam == "" {
		sortParam = "value_desc"
		if typ == "date" {
			sortParam = "key_asc"
		}
	}
	switch sortParam {
	case "value_asc":
		return "agg IS NULL, agg ASC, gk ASC"
	case "key_asc":
		return "gk ASC"
	case "key_desc":
		return "gk DESC"
	}
	return "agg IS NULL, agg DESC, gk ASC"
}

// invalidResult answers a widget that cannot be computed as asked. The code
// and params let the browser word it; msg is the English fallback.
func invalidResult(code, msg string, params map[string]any) widgetResult {
	return widgetResult{Kind: "error", Error: "invalid", Code: code, Params: params, Message: msg}
}

// failedResult maps a failed query to a code: a deadline is a timeout, any
// other error is a plain failure.
func failedResult(ctx context.Context) widgetResult {
	if ctx.Err() != nil {
		return widgetResult{Kind: "error", Error: "timeout"}
	}
	return widgetResult{Kind: "error", Error: "failed"}
}

// handleDashboardQuery computes every widget of a dashboard in one request.
// The widgets come from the body, so the editor can preview unsaved ones;
// each source is still checked against the viewer's own permission.
func (s *Server) handleDashboardQuery(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !s.canReadReq(r, id) {
		httpError(w, 404, "not a dashboard")
		return
	}
	var typ string
	if s.db.QueryRow(`SELECT type FROM pages WHERE id = ?`, id).Scan(&typ) != nil || typ != "dashboard" {
		httpError(w, 404, "not a dashboard")
		return
	}
	var body struct {
		Widgets []dashboardWidget `json:"widgets"`
		Today   string            `json:"today"`
	}
	if err := decodeJSON(w, r, &body); err != nil {
		httpError(w, 400, "invalid JSON")
		return
	}
	if len(body.Widgets) > maxDashboardWidgets {
		httpErrorCode(w, 400, "dashboard_invalid", fmt.Sprintf("A dashboard has at most %d widgets.", maxDashboardWidgets))
		return
	}
	// The viewer's day, as in handleCollectionRows; a zero time means the
	// server's day.
	var today time.Time
	if day, ok := parseTodayParam(body.Today); ok {
		today = day
	}

	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	u := requestUser(r)
	results := map[string]widgetResult{}
	for i := range body.Widgets {
		dw := body.Widgets[i]
		if iss := validateWidget(&dw); iss != nil {
			results[dw.ID] = invalidResult(iss.Code, iss.Message, iss.Params)
			continue
		}
		if dw.Type == "text" {
			continue
		}
		if ctx.Err() != nil {
			results[dw.ID] = widgetResult{Kind: "error", Error: "timeout"}
			continue
		}
		if !s.dashboardSourceOK(r, id, dw.Source) {
			results[dw.ID] = widgetResult{Kind: "error", Error: "unavailable"}
			continue
		}
		results[dw.ID] = s.aggregateWidget(ctx, u, dw, today)
	}
	writeJSON(w, map[string]any{"results": results})
}
