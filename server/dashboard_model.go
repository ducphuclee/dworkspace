package server

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"fmt"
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
	maxDashboardY          = 1000 // highest row a widget may start at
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
	HideEmpty    bool           `json:"hideEmpty,omitempty"`    // bar/line/pie: leave the "" bucket out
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

	// Position on the 12-column grid: send both or neither. Nil on both means
	// the widget is placed automatically. X is 0..12-W, Y is 0..maxDashboardY.
	X *int `json:"x,omitempty"`
	Y *int `json:"y,omitempty"`
}

type dashboardConfig struct {
	Layout        json.RawMessage   `json:"layout"` // JSON object, e.g. {"columns":12}
	Widgets       []dashboardWidget `json:"widgets"`
	Variables     json.RawMessage   `json:"variables"` // JSON object, reserved for V2 (stored as given)
	ConfigVersion int               `json:"configVersion"`
	UpdatedAt     string            `json:"updatedAt"`
}

// dashIssue is one rule a dashboard config breaks. Code is the stable machine
// code the browser turns into its own language; Message is the English
// sentence for curl and MCP agents; Params holds the values the sentence
// needs, such as {"max": 48}.
type dashIssue struct {
	Code    string
	Message string
	Params  map[string]any
}

func (i *dashIssue) Error() string { return i.Message }

// validateWidget checks one widget's SHAPE (no database access) and fills
// defaults (W, H, Aggregate "count", Limit). Returns nil when the widget is
// fine. Rules:
//   - id safe & non-empty, type known, title <= 200 runes, text <= 10000 runes
//   - W 0 → 4, H 0 → 2; then 1 <= W <= 12, 1 <= H <= 12
//   - X and Y both set or both nil (position_incomplete); X 0..12-W; Y 0..1000
//   - text: Source must be "" and Query is ignored (set to nil)
//   - every other type: Source non-empty; Query nil → &widgetQuery{}
//   - aggregate in count|sum|avg|min|max ("" → count); non-count needs Property
//   - Property / GroupBy / Columns / every filter Property: safePropID
//   - bar|line|pie: GroupBy required; metric/table: GroupBy must be ""
//   - Bucket in ""|day|month|year
//   - len(Filters) <= 20, len(FilterGroups) <= 10, each group <= 20
//   - Limit: 0 → default for the kind; then clamp to max (groups 50, table 50)
//   - table: len(Columns) <= 12; Sort "" or "<safe prop>:asc|desc"
//   - groups: Sort "" or one of value_desc|value_asc|key_asc|key_desc
func validateWidget(w *dashboardWidget) *dashIssue {
	if w.ID == "" || !safePropID(w.ID) {
		return &dashIssue{Code: "widget_id_invalid", Message: "widget id must be 1-64 letters, digits, _ or -"}
	}
	if !widgetTypes[w.Type] {
		return &dashIssue{Code: "widget_type_unknown", Message: "unknown widget type"}
	}
	if utf8.RuneCountInString(w.Title) > maxWidgetTitle {
		return &dashIssue{Code: "widget_title_too_long", Message: "widget title is too long", Params: map[string]any{"max": maxWidgetTitle}}
	}
	if utf8.RuneCountInString(w.Text) > maxWidgetText {
		return &dashIssue{Code: "widget_text_too_long", Message: "widget text is too long", Params: map[string]any{"max": maxWidgetText}}
	}
	if w.W == 0 {
		w.W = 4
	}
	if w.H == 0 {
		w.H = 2
	}
	if w.W < 1 || w.W > maxGridColumns {
		return &dashIssue{Code: "widget_size_invalid", Message: "widget width must be between 1 and 12", Params: map[string]any{"max": maxGridColumns}}
	}
	if w.H < 1 || w.H > maxWidgetHeight {
		return &dashIssue{Code: "widget_size_invalid", Message: "widget height must be between 1 and 12", Params: map[string]any{"max": maxWidgetHeight}}
	}
	if (w.X == nil) != (w.Y == nil) {
		return &dashIssue{Code: "position_incomplete", Message: "A position needs both x and y."}
	}
	if w.X != nil {
		maxX := maxGridColumns - w.W
		if *w.X < 0 || *w.X > maxX {
			return &dashIssue{Code: "position_out_of_bounds", Message: fmt.Sprintf("x must be between 0 and %d for this width.", maxX), Params: map[string]any{"max": maxX}}
		}
		if *w.Y < 0 || *w.Y > maxDashboardY {
			return &dashIssue{Code: "position_out_of_bounds", Message: fmt.Sprintf("y must be between 0 and %d.", maxDashboardY), Params: map[string]any{"max": maxDashboardY}}
		}
	}
	if w.Type == "text" {
		w.Source = ""
		w.Query = nil
		return nil
	}
	if w.Source == "" {
		return &dashIssue{Code: "widget_needs_source", Message: "widget needs a source collection"}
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
			return &dashIssue{Code: "aggregate_needs_property", Message: "this aggregate needs a number property"}
		}
	default:
		return &dashIssue{Code: "aggregate_unknown", Message: "unknown aggregate"}
	}
	if q.Property != "" && !safePropID(q.Property) {
		return &dashIssue{Code: "property_id_invalid", Message: "invalid property id"}
	}
	switch w.Type {
	case "bar", "line", "pie":
		if q.GroupBy == "" {
			return &dashIssue{Code: "chart_needs_group_by", Message: "this chart needs a property to group by"}
		}
	default:
		if q.GroupBy != "" {
			return &dashIssue{Code: "group_by_charts_only", Message: "only charts can group by a property"}
		}
	}
	if q.GroupBy != "" && !safePropID(q.GroupBy) {
		return &dashIssue{Code: "property_id_invalid", Message: "invalid groupBy property id"}
	}
	switch q.Bucket {
	case "", "day", "month", "year":
	default:
		return &dashIssue{Code: "bucket_unknown", Message: "unknown date bucket"}
	}
	if len(q.Filters) > maxWidgetFilters {
		return &dashIssue{Code: "too_many_filters", Message: "too many filters", Params: map[string]any{"max": maxWidgetFilters}}
	}
	if len(q.FilterGroups) > maxWidgetFilterGroups {
		return &dashIssue{Code: "too_many_filter_groups", Message: "too many filter groups", Params: map[string]any{"max": maxWidgetFilterGroups}}
	}
	for _, f := range q.Filters {
		if !safePropID(f.Property) {
			return &dashIssue{Code: "property_id_invalid", Message: "invalid filter property id"}
		}
	}
	for _, g := range q.FilterGroups {
		if len(g) > maxWidgetGroupConds {
			return &dashIssue{Code: "too_many_group_conditions", Message: "too many conditions in a filter group", Params: map[string]any{"max": maxWidgetGroupConds}}
		}
		for _, f := range g {
			if !safePropID(f.Property) {
				return &dashIssue{Code: "property_id_invalid", Message: "invalid filter property id"}
			}
		}
	}
	if len(q.Columns) > maxTableColumns {
		return &dashIssue{Code: "too_many_columns", Message: "too many table columns", Params: map[string]any{"max": maxTableColumns}}
	}
	for _, c := range q.Columns {
		if !safePropID(c) {
			return &dashIssue{Code: "property_id_invalid", Message: "invalid column property id"}
		}
	}
	switch w.Type {
	case "bar", "line", "pie":
		switch q.Sort {
		case "", "value_desc", "value_asc", "key_asc", "key_desc":
		default:
			return &dashIssue{Code: "sort_invalid", Message: "unknown sort for a chart"}
		}
		q.Limit = clampLimit(q.Limit, defaultGroupLimit, maxGroupLimit)
	case "table":
		if q.Sort != "" {
			i := strings.LastIndexByte(q.Sort, ':')
			if i < 0 || (q.Sort[i+1:] != "asc" && q.Sort[i+1:] != "desc") {
				return &dashIssue{Code: "sort_invalid", Message: "table sort must be property:asc or property:desc"}
			}
			if !safePropID(q.Sort[:i]) {
				return &dashIssue{Code: "property_id_invalid", Message: "invalid property id"}
			}
		}
		q.Limit = clampLimit(q.Limit, defaultTableLimit, maxTableLimit)
	}
	return nil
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
func validateDashboard(cfg *dashboardConfig) *dashIssue {
	if len(cfg.Widgets) > maxDashboardWidgets {
		return &dashIssue{Code: "too_many_widgets", Message: "a dashboard can have at most 48 widgets", Params: map[string]any{"max": maxDashboardWidgets}}
	}
	seen := make(map[string]bool, len(cfg.Widgets))
	for i := range cfg.Widgets {
		w := &cfg.Widgets[i]
		if iss := validateWidget(w); iss != nil {
			return iss
		}
		if seen[w.ID] {
			return &dashIssue{Code: "widget_ids_duplicate", Message: "widget ids must be unique"}
		}
		seen[w.ID] = true
	}
	var iss *dashIssue
	if cfg.Layout, iss = objectOrEmpty(cfg.Layout, "layout"); iss != nil {
		return iss
	}
	if cfg.Variables, iss = objectOrEmpty(cfg.Variables, "variables"); iss != nil {
		return iss
	}
	return nil
}

// objectOrEmpty returns raw as a JSON object, "{}" when it is absent or null.
func objectOrEmpty(raw json.RawMessage, name string) (json.RawMessage, *dashIssue) {
	if len(bytes.TrimSpace(raw)) == 0 || string(bytes.TrimSpace(raw)) == "null" {
		return json.RawMessage("{}"), nil
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(raw, &obj); err != nil {
		return raw, &dashIssue{Code: "config_not_object", Message: name + " must be a JSON object", Params: map[string]any{"field": name}}
	}
	return raw, nil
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
