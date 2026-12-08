package server

import (
	"context"
	"encoding/json"
	"strconv"
	"strings"
	"time"
)

// dashboardTypeLabels names a widget type the way the editor does.
var dashboardTypeLabels = map[string]string{
	"metric": "Metric", "bar": "Bar chart", "line": "Line chart",
	"pie": "Pie chart", "table": "Table", "text": "Text",
}

// dashboardAggregateWords names each aggregate for a reader.
var dashboardAggregateWords = map[string]string{
	"sum": "Sum", "avg": "Average", "min": "Minimum", "max": "Maximum",
}

// dashboardMarkdown renders a dashboard for reading outside the app: the title,
// the description, then one section per widget in layout order, each with the
// query in words and the answer computed for u right now. withConfig appends
// the widgets JSON, which is what an agent edits with set_dashboard.
func (s *Server) dashboardMarkdown(p *page, u *user, withConfig bool) (string, error) {
	cfg, err := s.loadDashboard(p.ID)
	if err != nil {
		return "", err
	}
	title := p.Title
	if title == "" {
		title = "Untitled"
	}
	var b strings.Builder
	b.WriteString("# " + oneLine(title) + "\n\n")
	if p.Description != "" {
		b.WriteString(p.Description + "\n\n")
	}
	// One deadline for the whole dashboard, as the live query has.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cache := map[string]*dashSource{}
	for _, w := range cfg.Widgets {
		s.writeDashboardWidget(ctx, &b, u, p.WorkspaceID, w, cache)
	}
	if withConfig {
		widgets, err := json.MarshalIndent(cfg.Widgets, "", "  ")
		if err != nil {
			return "", err
		}
		b.WriteString("## Configuration\n\n```json\n" + string(widgets) + "\n```\n")
	}
	return b.String(), nil
}

// dashSource is what a widget's source collection says about itself. A nil
// *dashSource means u may not read it; its methods then fall back to ids.
type dashSource struct {
	title    string
	types    map[string]string // property id → type
	names    map[string]string // property id → name
	options  map[string]string // "property/option id" → option name
	userName func(id string) string
}

func (d *dashSource) propName(id string) string {
	if d != nil && d.names[id] != "" {
		return d.names[id]
	}
	return id
}

func (d *dashSource) propType(id string) string {
	if d == nil {
		return ""
	}
	return d.types[id]
}

// valueName is the option's name for a select or multiselect value, the user's
// name for a person value, and the value itself for everything else.
func (d *dashSource) valueName(prop, v string) string {
	if d != nil {
		if d.types[prop] == "person" && v != "" && d.userName != nil {
			if n := d.userName(v); n != "" {
				return n
			}
		}
		if n := d.options[prop+"/"+v]; n != "" {
			return n
		}
	}
	return v
}

func (s *Server) loadDashSource(id string) *dashSource {
	schema, _, err := s.loadCollection(id)
	if err != nil {
		return nil
	}
	d := &dashSource{types: map[string]string{}, names: map[string]string{}, options: map[string]string{}}
	s.db.QueryRow(`SELECT title FROM pages WHERE id = ?`, id).Scan(&d.title)
	// One lookup per user for this export; an unknown id stays "" and the
	// caller falls back to the raw value.
	users := map[string]string{}
	d.userName = func(uid string) string {
		if n, ok := users[uid]; ok {
			return n
		}
		var n string
		s.db.QueryRow(`SELECT name FROM users WHERE id = ?`, uid).Scan(&n)
		users[uid] = n
		return n
	}
	for _, p := range schema {
		pid, _ := p["id"].(string)
		name, _ := p["name"].(string)
		typ, _ := p["type"].(string)
		d.types[pid] = typ
		d.names[pid] = name
		opts, _ := p["options"].([]any)
		for _, o := range opts {
			om, _ := o.(map[string]any)
			oid, _ := om["id"].(string)
			oname, _ := om["name"].(string)
			d.options[pid+"/"+oid] = oname
		}
	}
	return d
}

// dashboardSourceFor loads a source once per export. It returns nil when u may
// not read the source, so nothing of it reaches the Markdown.
func (s *Server) dashboardSourceFor(u *user, dashWS, id string, cache map[string]*dashSource) *dashSource {
	if d, ok := cache[id]; ok {
		return d
	}
	var d *dashSource
	if s.dashboardSourceReadable(u, dashWS, id) {
		d = s.loadDashSource(id)
	}
	cache[id] = d
	return d
}

func (s *Server) writeDashboardWidget(ctx context.Context, b *strings.Builder, u *user, dashWS string, w dashboardWidget, cache map[string]*dashSource) {
	heading := oneLine(w.Title)
	if heading == "" {
		heading = dashboardTypeLabel(w.Type)
	}
	b.WriteString("## " + heading + "\n\n")
	if w.Type == "text" {
		b.WriteString(w.Text + "\n\n")
		return
	}
	// validateWidget fills the defaults the query words and the answer read.
	iss := validateWidget(&w)
	b.WriteString("- Type: " + dashboardTypeLabel(w.Type) + "\n")
	if iss != nil {
		b.WriteString("- Error: " + oneLine(iss.Message) + "\n\n")
		return
	}
	ds := s.dashboardSourceFor(u, dashWS, w.Source, cache)
	if ds == nil {
		b.WriteString("- Source: (not available)\n")
		for _, line := range dashboardQueryWords(w, nil) {
			b.WriteString("- " + oneLine(line) + "\n")
		}
		b.WriteString("- Error: " + errDashboardSource.Error() + "\n\n")
		return
	}
	srcTitle := ds.title
	if srcTitle == "" {
		srcTitle = "Untitled"
	}
	b.WriteString("- Source: " + oneLine(srcTitle) + "\n")
	for _, line := range dashboardQueryWords(w, ds) {
		b.WriteString("- " + oneLine(line) + "\n")
	}
	res := s.aggregateWidget(ctx, u, w, time.Time{})
	writeDashboardAnswer(b, w, ds, res)
}

// writeDashboardAnswer writes the computed answer: a value, a two-column group
// table, a rows table, or the English message of an error.
func writeDashboardAnswer(b *strings.Builder, w dashboardWidget, ds *dashSource, res widgetResult) {
	switch res.Kind {
	case "value":
		b.WriteString("- Value: " + dashNumber(res.Value) + "\n\n")
	case "groups":
		b.WriteString("- Rows matched: " + strconv.Itoa(res.Count) + "\n\n")
		b.WriteString("| Key | Value |\n| --- | --- |\n")
		for _, g := range res.Groups {
			key := ds.valueName(w.Query.GroupBy, g.Key)
			if key == "" {
				key = "(none)"
			}
			b.WriteString("| " + mdCell(key) + " | " + dashNumber(g.Value) + " |\n")
		}
		if res.Truncated {
			b.WriteString("\nOnly the first " + strconv.Itoa(len(res.Groups)) + " groups are shown.\n")
		}
		b.WriteString("\n")
	case "rows":
		b.WriteString("- Showing " + strconv.Itoa(len(res.Rows)) + " of " + strconv.Itoa(res.Total) + " rows\n\n")
		cols := w.Query.Columns
		b.WriteString("| Title")
		for _, c := range cols {
			b.WriteString(" | " + mdCell(ds.propName(c)))
		}
		b.WriteString(" |\n| ---")
		for range cols {
			b.WriteString(" | ---")
		}
		b.WriteString(" |\n")
		for _, row := range res.Rows {
			title, _ := row["title"].(string)
			if title == "" {
				title = "Untitled"
			}
			props, _ := row["props"].(map[string]any)
			b.WriteString("| " + mdCell(title))
			for _, c := range cols {
				b.WriteString(" | " + mdCell(cellText(props[c], c, ds)))
			}
			b.WriteString(" |\n")
		}
		b.WriteString("\n")
	default:
		b.WriteString("- Error: " + dashErrorText(res) + "\n\n")
	}
}

// dashErrorText is the English sentence for a widget that has no answer.
func dashErrorText(res widgetResult) string {
	switch res.Error {
	case "invalid":
		return oneLine(res.Message)
	case "timeout":
		return "Took too long to compute."
	case "unavailable":
		return errDashboardSource.Error()
	}
	return "Could not be computed."
}

// dashboardQueryWords states a widget's query in plain words, with the source's
// property names. It needs a validated widget; ds may be nil, then the ids show.
func dashboardQueryWords(w dashboardWidget, ds *dashSource) []string {
	q := w.Query
	var out []string

	var query string
	switch {
	case w.Type == "table":
		query = "rows"
	case q.Aggregate == "count":
		query = "count of rows"
	default:
		query = dashboardAggregateWords[q.Aggregate] + " of " + ds.propName(q.Property)
	}
	if q.GroupBy != "" {
		query += ", grouped by " + ds.propName(q.GroupBy)
		if q.Bucket != "" {
			query += " by " + q.Bucket
		}
		query += ", " + groupSortWords(q.Sort, ds.propType(q.GroupBy))
		query += ", up to " + strconv.Itoa(q.Limit) + " groups"
	}
	if w.Type == "table" {
		if q.Sort != "" {
			prop, dir, _ := strings.Cut(q.Sort, ":")
			order := "ascending"
			if dir == "desc" {
				order = "descending"
			}
			query += ", sorted by " + ds.propName(prop) + " " + order
		}
		query += ", up to " + strconv.Itoa(q.Limit) + " rows"
	}
	out = append(out, "Query: "+query)

	if w.Type == "table" && len(q.Columns) > 0 {
		names := make([]string, 0, len(q.Columns))
		for _, c := range q.Columns {
			names = append(names, ds.propName(c))
		}
		out = append(out, "Columns: "+strings.Join(names, ", "))
	}
	if len(q.Filters) > 0 {
		conds := make([]string, 0, len(q.Filters))
		for _, f := range q.Filters {
			conds = append(conds, filterWords(f, ds))
		}
		out = append(out, "Filters, all of: "+strings.Join(conds, "; "))
	}
	if len(q.FilterGroups) > 0 {
		groups := make([]string, 0, len(q.FilterGroups))
		for _, g := range q.FilterGroups {
			conds := make([]string, 0, len(g))
			for _, f := range g {
				conds = append(conds, filterWords(f, ds))
			}
			groups = append(groups, "("+strings.Join(conds, " and ")+")")
		}
		out = append(out, "Filter groups, at least one of: "+strings.Join(groups, " or "))
	}
	return out
}

// filterOpWords says each operator in words, as the editor does.
var filterOpWords = map[string]string{
	"is": "is", "is_not": "is not", "contains": "contains",
	"gt": "is greater than", "lt": "is less than", "between": "is between",
	"is_empty": "is empty", "is_not_empty": "is not empty",
}

// filterWords is one condition as "property op value", with names for the
// property, the options and the people, and " or " between several values.
// An empty op reads as the query reads it: is, or is not empty without a value.
func filterWords(f filterJSON, ds *dashSource) string {
	op := f.Op
	if op == "" {
		op = "is"
		if f.Value == "" {
			op = "is_not_empty"
		}
	}
	word, known := filterOpWords[op]
	if !known {
		word = op
	}
	out := ds.propName(f.Property) + " " + word
	switch op {
	case "is_empty", "is_not_empty":
		return out
	case "between":
		return out + " " + f.Value + " and " + f.Value2
	}
	val := ds.valueName(f.Property, f.Value)
	if len(f.Values) > 0 {
		names := make([]string, 0, len(f.Values))
		for _, v := range f.Values {
			names = append(names, ds.valueName(f.Property, v))
		}
		val = strings.Join(names, " or ")
	}
	if val != "" {
		out += " " + val
	}
	return out
}

// groupSortWords says the bucket order in words; the defaults match groupOrder.
func groupSortWords(sortParam, keyType string) string {
	if sortParam == "" {
		sortParam = "value_desc"
		if keyType == "date" {
			sortParam = "key_asc"
		}
	}
	switch sortParam {
	case "value_asc":
		return "lowest value first"
	case "key_asc":
		return "keys ascending"
	case "key_desc":
		return "keys descending"
	}
	return "highest value first"
}

// cellText is one property value as a table cell reads it.
func cellText(v any, prop string, ds *dashSource) string {
	switch t := v.(type) {
	case string:
		return ds.valueName(prop, t)
	case bool:
		if t {
			return "✓"
		}
	case float64:
		return strconv.FormatFloat(t, 'f', -1, 64)
	case []any:
		parts := make([]string, 0, len(t))
		for _, item := range t {
			if str, ok := item.(string); ok {
				parts = append(parts, ds.valueName(prop, str))
			}
		}
		return strings.Join(parts, ", ")
	}
	return ""
}

// dashNumber writes a computed number. nil means nothing to aggregate: a dash.
func dashNumber(v *float64) string {
	if v == nil {
		return "—"
	}
	return strconv.FormatFloat(*v, 'f', -1, 64)
}

func dashboardTypeLabel(typ string) string {
	if l, ok := dashboardTypeLabels[typ]; ok {
		return l
	}
	return typ
}

// oneLine keeps a value on one line, for headings and list items.
var oneLineReplacer = strings.NewReplacer("\r\n", " ", "\n", " ", "\r", " ")

func oneLine(s string) string { return oneLineReplacer.Replace(s) }

// mdCell is oneLine with pipes escaped, for a Markdown table cell.
func mdCell(s string) string { return strings.ReplaceAll(oneLine(s), "|", "\\|") }
