package server

import (
	"encoding/json"
	"strings"
	"testing"
)

// Free placement: an optional x and y on a widget. The rules run after W and H
// get their defaults, so a widget with w 0 is 4 columns wide when it is checked.
// The REST side is PUT /api/dashboards/{id}; the MCP side is set_dashboard.

func TestDashboardPositionRules(t *testing.T) {
	ptr := func(n int) *int { return &n }
	cases := []struct {
		name   string
		w      dashboardWidget
		reason string // "" when the widget is valid
	}{
		{"neither set", dashboardWidget{ID: "a", Type: "text", W: 4, H: 2}, ""},
		{"both set", dashboardWidget{ID: "a", Type: "text", W: 4, H: 2, X: ptr(0), Y: ptr(0)}, ""},
		{"x at the right edge", dashboardWidget{ID: "a", Type: "text", W: 4, H: 2, X: ptr(8), Y: ptr(0)}, ""},
		{"x past the right edge", dashboardWidget{ID: "a", Type: "text", W: 4, H: 2, X: ptr(9), Y: ptr(0)}, "position_out_of_bounds"},
		{"x negative", dashboardWidget{ID: "a", Type: "text", W: 4, H: 2, X: ptr(-1), Y: ptr(0)}, "position_out_of_bounds"},
		{"y at the limit", dashboardWidget{ID: "a", Type: "text", W: 4, H: 2, X: ptr(0), Y: ptr(1000)}, ""},
		{"y past the limit", dashboardWidget{ID: "a", Type: "text", W: 4, H: 2, X: ptr(0), Y: ptr(1001)}, "position_out_of_bounds"},
		{"y negative", dashboardWidget{ID: "a", Type: "text", W: 4, H: 2, X: ptr(0), Y: ptr(-1)}, "position_out_of_bounds"},
		{"x without y", dashboardWidget{ID: "a", Type: "text", W: 4, H: 2, X: ptr(0)}, "position_incomplete"},
		{"y without x", dashboardWidget{ID: "a", Type: "text", W: 4, H: 2, Y: ptr(0)}, "position_incomplete"},
		{"width 0 defaults to 4 before the bound", dashboardWidget{ID: "a", Type: "text", X: ptr(8), Y: ptr(0)}, ""},
		{"width 0 defaults to 4, so x 9 is out", dashboardWidget{ID: "a", Type: "text", X: ptr(9), Y: ptr(0)}, "position_out_of_bounds"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			w := c.w
			got := ""
			if iss := validateWidget(&w); iss != nil {
				got = iss.Code
			}
			if got != c.reason {
				t.Errorf("reason = %q, want %q", got, c.reason)
			}
		})
	}
}

func TestDashboardPositionIssueParams(t *testing.T) {
	x, y := 9, 0
	w := dashboardWidget{ID: "a", Type: "text", W: 4, H: 2, X: &x, Y: &y}
	iss := validateWidget(&w)
	if iss == nil {
		t.Fatal("x 9 with w 4 passed validation")
	}
	if iss.Message != "x must be between 0 and 8 for this width." {
		t.Errorf("message = %q", iss.Message)
	}
	if iss.Params["max"] != 8 {
		t.Errorf("max = %v, want 8", iss.Params["max"])
	}

	y = 1001
	x = 0
	w = dashboardWidget{ID: "a", Type: "text", W: 4, H: 2, X: &x, Y: &y}
	iss = validateWidget(&w)
	if iss == nil || iss.Params["max"] != 1000 {
		t.Errorf("y 1001: issue = %+v, want position_out_of_bounds with max 1000", iss)
	}
}

func TestDashboardPositionRoundTrip(t *testing.T) {
	s := testServer(t)
	admin, cookie := signedIn(t, s, "dash-pos@example.test")
	ws := s.firstWorkspaceOf(t, admin)
	dash := dashCreate(t, s, cookie, ws, "")

	body := `{"widgets":[` +
		`{"id":"a","type":"text","title":"A","w":6,"h":2,"x":0,"y":0,"text":"left"},` +
		`{"id":"b","type":"text","title":"B","w":6,"h":2,"x":6,"y":3,"text":"right"},` +
		`{"id":"c","type":"text","title":"C","w":4,"h":2,"text":"automatic"}]}`
	if rec := dashPut(t, s, cookie, dash, body); rec.Code != 200 {
		t.Fatalf("PUT with positions: status %d: %s", rec.Code, rec.Body.String())
	}

	want := map[string][2]int{"a": {0, 0}, "b": {6, 3}}
	check := func(where string, widgets []dashboardWidget) {
		t.Helper()
		if len(widgets) != 3 {
			t.Fatalf("%s: %d widgets, want 3", where, len(widgets))
		}
		for _, w := range widgets {
			p, placed := want[w.ID]
			if !placed {
				if w.X != nil || w.Y != nil {
					t.Errorf("%s: widget %s has a position, want none", where, w.ID)
				}
				continue
			}
			if w.X == nil || w.Y == nil || *w.X != p[0] || *w.Y != p[1] {
				t.Errorf("%s: widget %s position = %v/%v, want %d/%d", where, w.ID, w.X, w.Y, p[0], p[1])
			}
		}
	}
	check("stored", dashStoredWidgets(t, s, dash))

	rec := dashGet(t, s, cookie, dash)
	if rec.Code != 200 {
		t.Fatalf("GET: status %d", rec.Code)
	}
	var cfg struct {
		Widgets []dashboardWidget `json:"widgets"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &cfg); err != nil {
		t.Fatalf("GET body is not JSON: %v", err)
	}
	check("GET", cfg.Widgets)
}

func TestDashboardPositionRefusedOnPut(t *testing.T) {
	s := testServer(t)
	admin, cookie := signedIn(t, s, "dash-pos-refuse@example.test")
	ws := s.firstWorkspaceOf(t, admin)
	dash := dashCreate(t, s, cookie, ws, "")

	cases := []struct {
		name   string
		body   string
		reason string
		max    float64
	}{
		{"runs past the right edge", `{"widgets":[{"id":"a","type":"text","w":4,"h":2,"x":9,"y":0}]}`, "position_out_of_bounds", 8},
		{"y past the limit", `{"widgets":[{"id":"a","type":"text","w":4,"h":2,"x":0,"y":1001}]}`, "position_out_of_bounds", 1000},
		{"x without y", `{"widgets":[{"id":"a","type":"text","w":4,"h":2,"x":0}]}`, "position_incomplete", 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			rec := dashPut(t, s, cookie, dash, c.body)
			if rec.Code != 400 {
				t.Fatalf("status %d, want 400: %s", rec.Code, rec.Body.String())
			}
			if code := dashErrCode(t, rec); code != "dashboard_invalid" {
				t.Errorf("code = %q, want dashboard_invalid", code)
			}
			if reason := dashErrReason(t, rec); reason != c.reason {
				t.Errorf("reason = %q, want %q", reason, c.reason)
			}
			if c.reason == "position_out_of_bounds" {
				var e struct {
					Max float64 `json:"max"`
				}
				if err := json.Unmarshal(rec.Body.Bytes(), &e); err != nil || e.Max != c.max {
					t.Errorf("max = %v, want %v (%s)", e.Max, c.max, rec.Body.String())
				}
			}
		})
	}
}

func TestMCPSetDashboardPositions(t *testing.T) {
	s, u, _, ws, _ := mcpDashSetup(t)
	id := mcpDashMake(t, s, u, ws, `[]`)

	if _, err := callTool(t, s, u, "set_dashboard",
		`{"page_id":"`+id+`","widgets":[`+
			`{"id":"t1","type":"text","title":"Left","w":6,"h":2,"x":0,"y":0,"text":"a"},`+
			`{"id":"t2","type":"text","title":"Free","w":4,"h":2,"text":"b"}]}`); err != nil {
		t.Fatalf("set_dashboard with a position: %v", err)
	}
	stored := dashStoredWidgets(t, s, id)
	if len(stored) != 2 {
		t.Fatalf("stored %d widgets, want 2", len(stored))
	}
	if stored[0].ID != "t1" || stored[0].X == nil || stored[0].Y == nil || *stored[0].X != 0 || *stored[0].Y != 0 {
		t.Errorf("t1 stored as %+v, want position 0,0", stored[0])
	}
	if stored[1].ID != "t2" || stored[1].X != nil || stored[1].Y != nil {
		t.Errorf("t2 stored as %+v, want no position", stored[1])
	}

	_, err := callTool(t, s, u, "set_dashboard",
		`{"page_id":"`+id+`","widgets":[{"id":"t1","type":"text","x":2}]}`)
	if err == nil || !strings.Contains(err.Error(), "A position needs both x and y.") {
		t.Errorf("x without y over MCP: err = %v, want the position_incomplete sentence", err)
	}
}
