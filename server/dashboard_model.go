package server

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"strings"
	"unicode/utf8"
)

const (
	dashboardConfigVersion = 1
	maxDashboardWidgets    = 48
	maxDashboardBytes      = 256 << 10 // whole PUT body
	maxWidgetTitle         = 200
	maxWidgetText          = 10000
	maxWidgetFilters       = 20 // flat conditions
	maxWidgetFilterGroups  = 10
	maxWidgetGroupConds    = 20 // per group
	defaultGroupLimit      = 20
	maxGroupLimit          = 50
	defaultTableLimit      = 10
	maxTableLimit          = 50
	maxTableColumns        = 12
	maxGridColumns         = 12
	maxWidgetHeight        = 12
)

var widgetTypes = map[string]bool{"metric": true, "bar": true, "line": true, "pie": true, "table": true, "text": true}

// widgetQuery: what a widget asks of its source collection.
type widgetQuery struct {
	Aggregate    string         `json:"aggregate"`              // count|sum|avg|min|max ("" = count)
	Property     string         `json:"property,omitempty"`     // number property for sum/avg/min/max
	GroupBy      string         `json:"groupBy,omitempty"`      // property id (bar/line/pie)
	Bucket       string         `json:"bucket,omitempty"`       // ""|day|month|year — date groupBy only
	Filters      []filterJSON   `json:"filters,omitempty"`      // ANDed (filterJSON is in collections.go)
	FilterGroups [][]filterJSON `json:"filterGroups,omitempty"` // ORed groups, AND inside
	Sort         string         `json:"sort,omitempty"`         // groups: value_desc|value_asc|key_asc|key_desc; table: "<propId>:asc|desc"
	Limit        int            `json:"limit,omitempty"`        // groups: buckets (default 20, max 50); table: rows (default 10, max 50)
	Columns      []string       `json:"columns,omitempty"`      // table: property ids to show (max 12)
}

type dashboardWidget struct {
	ID     string       `json:"id"`               // 1..64 chars, [A-Za-z0-9_-] (use safePropID)
	Type   string       `json:"type"`             // key of widgetTypes
	Title  string       `json:"title"`            // <= 200 runes
	W      int          `json:"w"`                // column span 1..12 (0 → default 4)
	H      int          `json:"h"`                // row span 1..12 (0 → default 2)
	Source string       `json:"source,omitempty"` // collection page id; required unless type == "text"
	Query  *widgetQuery `json:"query,omitempty"`
	Text   string       `json:"text,omitempty"` // text widget only, <= 10000 runes
}

type dashboardConfig struct {
	Layout        json.RawMessage   `json:"layout"` // JSON object, e.g. {"columns":12}
	Widgets       []dashboardWidget `json:"widgets"`
	Variables     json.RawMessage   `json:"variables"` // JSON object, reserved for V2 (stored as given)
	ConfigVersion int               `json:"configVersion"`
	UpdatedAt     string            `json:"updatedAt"`
}

// validateWidget checks one widget's SHAPE (no database access) and fills
// defaults (W, H, Aggregate "count", Limit). Returns a human-readable English
// error or "".
func validateWidget(w *dashboardWidget) string {
	if w.ID == "" || !safePropID(w.ID) {
		return "widget id must be 1-64 letters, digits, _ or -"
	}
	if !widgetTypes[w.Type] {
		return "unknown widget type"
	}
	if utf8.RuneCountInString(w.Title) > maxWidgetTitle {
		return "widget title is too long"
	}
	if utf8.RuneCountInString(w.Text) > maxWidgetText {
		return "widget text is too long"
	}
	if w.W == 0 {
		w.W = 4
	}
	if w.H == 0 {
		w.H = 2
	}
	if w.W < 1 || w.W > maxGridColumns {
		return "widget width must be between 1 and 12"
	}
	if w.H < 1 || w.H > maxWidgetHeight {
		return "widget height must be between 1 and 12"
	}
	if w.Type == "text" {
		w.Source = ""
		w.Query = nil
		return ""
	}
	if w.Source == "" {
		return "widget needs a source collection"
	}
	if w.Query == nil {
		w.Query = &widgetQuery{}
	}
	q := w.Query
	if q.Aggregate == "" {
		q.Aggregate = "count"
	}
	switch q.Aggregate {
	case "count":
	case "sum", "avg", "min", "max":
		if q.Property == "" {
			return "this aggregate needs a number property"
		}
	default:
		return "unknown aggregate"
	}
	if q.Property != "" && !safePropID(q.Property) {
		return "invalid property id"
	}
	switch w.Type {
	case "bar", "line", "pie":
		if q.GroupBy == "" {
			return "this chart needs a property to group by"
		}
	default:
		if q.GroupBy != "" {
			return "only charts can group by a property"
		}
	}
	if q.GroupBy != "" && !safePropID(q.GroupBy) {
		return "invalid groupBy property id"
	}
	switch q.Bucket {
	case "", "day", "month", "year":
	default:
		return "unknown date bucket"
	}
	if len(q.Filters) > maxWidgetFilters {
		return "too many filters"
	}
	if len(q.FilterGroups) > maxWidgetFilterGroups {
		return "too many filter groups"
	}
	for _, f := range q.Filters {
		if !safePropID(f.Property) {
			return "invalid filter property id"
		}
	}
	for _, g := range q.FilterGroups {
		if len(g) > maxWidgetGroupConds {
			return "too many conditions in a filter group"
		}
		for _, f := range g {
			if !safePropID(f.Property) {
				return "invalid filter property id"
			}
		}
	}
	if len(q.Columns) > maxTableColumns {
		return "too many table columns"
	}
	for _, c := range q.Columns {
		if !safePropID(c) {
			return "invalid column property id"
		}
	}
	switch w.Type {
	case "bar", "line", "pie":
		switch q.Sort {
		case "", "value_desc", "value_asc", "key_asc", "key_desc":
		default:
			return "unknown sort for a chart"
		}
		q.Limit = clampLimit(q.Limit, defaultGroupLimit, maxGroupLimit)
	case "table":
		if q.Sort != "" {
			i := strings.LastIndexByte(q.Sort, ':')
			if i < 0 || !safePropID(q.Sort[:i]) || (q.Sort[i+1:] != "asc" && q.Sort[i+1:] != "desc") {
				return "table sort must be property:asc or property:desc"
			}
		}
		q.Limit = clampLimit(q.Limit, defaultTableLimit, maxTableLimit)
	}
	return ""
}

// clampLimit applies the default for 0 (or a negative value) and the maximum.
func clampLimit(n, def, max int) int {
	if n <= 0 {
		return def
	}
	if n > max {
		return max
	}
	return n
}

// validateDashboard: len(widgets) <= 48, ids unique, each validateWidget;
// layout/variables: empty → "{}", must be a JSON object otherwise.
func validateDashboard(cfg *dashboardConfig) string {
	if len(cfg.Widgets) > maxDashboardWidgets {
		return "a dashboard can have at most 48 widgets"
	}
	seen := make(map[string]bool, len(cfg.Widgets))
	for i := range cfg.Widgets {
		w := &cfg.Widgets[i]
		if msg := validateWidget(w); msg != "" {
			return msg
		}
		if seen[w.ID] {
			return "widget ids must be unique"
		}
		seen[w.ID] = true
	}
	var msg string
	if cfg.Layout, msg = objectOrEmpty(cfg.Layout, "layout"); msg != "" {
		return msg
	}
	if cfg.Variables, msg = objectOrEmpty(cfg.Variables, "variables"); msg != "" {
		return msg
	}
	return ""
}

// objectOrEmpty returns raw as a JSON object, "{}" when it is absent or null.
func objectOrEmpty(raw json.RawMessage, name string) (json.RawMessage, string) {
	if len(bytes.TrimSpace(raw)) == 0 || string(bytes.TrimSpace(raw)) == "null" {
		return json.RawMessage("{}"), ""
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(raw, &obj); err != nil {
		return raw, name + " must be a JSON object"
	}
	return raw, ""
}

// dashboardSources returns the distinct non-empty Source ids.
func dashboardSources(widgets []dashboardWidget) []string {
	var out []string
	seen := map[string]bool{}
	for _, w := range widgets {
		if w.Source != "" && !seen[w.Source] {
			seen[w.Source] = true
			out = append(out, w.Source)
		}
	}
	return out
}

// remapDashboardWidgets rewrites Source through idMap (old → new) where present
// and returns the new widgets JSON. Used by duplicate. Unparsable input is
// returned unchanged.
func remapDashboardWidgets(widgetsJSON string, idMap map[string]string) string {
	// Maps of raw fields rather than dashboardWidget, so a field this version
	// does not know survives the copy untouched.
	var widgets []map[string]json.RawMessage
	if err := json.Unmarshal([]byte(widgetsJSON), &widgets); err != nil || widgets == nil {
		return widgetsJSON
	}
	for _, w := range widgets {
		var src string
		if json.Unmarshal(w["source"], &src) != nil || src == "" {
			continue
		}
		if to, ok := idMap[src]; ok {
			w["source"], _ = json.Marshal(to)
		}
	}
	out, err := json.Marshal(widgets)
	if err != nil {
		return widgetsJSON
	}
	return string(out)
}

// createDefaultDashboard inserts the empty config row (ON CONFLICT DO NOTHING).
func (s *Server) createDefaultDashboard(pageID string) error {
	_, err := s.db.Exec(`INSERT INTO dashboards (page_id, layout, widgets, variables, config_version, updated_at)
		VALUES (?, '{"columns":12}', '[]', '{}', ?, '')
		ON CONFLICT(page_id) DO NOTHING`, pageID, dashboardConfigVersion)
	return err
}

// loadDashboard reads the row; a dashboard page without a row yields the
// defaults ({"columns":12}, [], {}, version 1). err only on a real DB error.
func (s *Server) loadDashboard(pageID string) (dashboardConfig, error) {
	var layout, widgets, variables, updatedAt string
	var version int
	err := s.db.QueryRow(`SELECT layout, widgets, variables, config_version, updated_at
		FROM dashboards WHERE page_id = ?`, pageID).Scan(&layout, &widgets, &variables, &version, &updatedAt)
	if err == sql.ErrNoRows {
		return dashboardConfig{
			Layout:        json.RawMessage(`{"columns":12}`),
			Widgets:       []dashboardWidget{},
			Variables:     json.RawMessage(`{}`),
			ConfigVersion: dashboardConfigVersion,
		}, nil
	}
	if err != nil {
		return dashboardConfig{}, err
	}
	cfg := dashboardConfig{
		Layout:        json.RawMessage(layout),
		Variables:     json.RawMessage(variables),
		ConfigVersion: version,
		UpdatedAt:     updatedAt,
	}
	if err := json.Unmarshal([]byte(widgets), &cfg.Widgets); err != nil {
		return dashboardConfig{}, err
	}
	if cfg.Widgets == nil {
		cfg.Widgets = []dashboardWidget{}
	}
	return cfg, nil
}
