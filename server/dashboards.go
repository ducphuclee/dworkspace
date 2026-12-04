package server

import (
	"encoding/json"
	"errors"
	"net/http"
)

// dashboardPage reports the workspace and title of a dashboard page, and
// whether the id names a dashboard at all.
func (s *Server) dashboardPage(id string) (ws, title string, ok bool) {
	var typ string
	if err := s.db.QueryRow(`SELECT type, workspace_id, title FROM pages WHERE id = ?`, id).Scan(&typ, &ws, &title); err != nil {
		return "", "", false
	}
	return ws, title, typ == "dashboard"
}

func (s *Server) handleGetDashboard(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !s.canReadReq(r, id) {
		httpError(w, 404, "not a dashboard")
		return
	}
	if _, _, ok := s.dashboardPage(id); !ok {
		httpError(w, 404, "not a dashboard")
		return
	}
	cfg, err := s.loadDashboard(id)
	if err != nil {
		httpError(w, 500, err.Error())
		return
	}
	writeJSON(w, cfg)
}

func (s *Server) handlePutDashboard(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !s.canWriteReq(r, id) {
		httpError(w, 404, "not a dashboard")
		return
	}
	ws, title, ok := s.dashboardPage(id)
	if !ok {
		httpError(w, 404, "not a dashboard")
		return
	}
	// Tighter than decodeJSON's 8 MiB: 48 widgets fit in a fraction of this.
	r.Body = http.MaxBytesReader(w, r.Body, maxDashboardBytes)
	// Each part stays raw until we know it was sent: an absent part keeps its
	// stored value, the same rule as PUT /api/collections.
	var body struct {
		Layout    json.RawMessage `json:"layout"`
		Widgets   json.RawMessage `json:"widgets"`
		Variables json.RawMessage `json:"variables"`
	}
	if err := decodeJSON(w, r, &body); err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			httpError(w, 413, "dashboard is too large")
			return
		}
		httpError(w, 400, "invalid JSON")
		return
	}
	sent := func(raw json.RawMessage) bool { return len(raw) > 0 && string(raw) != "null" }

	stored, err := s.loadDashboard(id)
	if err != nil {
		httpError(w, 500, err.Error())
		return
	}
	cfg := stored
	if sent(body.Layout) {
		cfg.Layout = body.Layout
	}
	if sent(body.Variables) {
		cfg.Variables = body.Variables
	}
	if sent(body.Widgets) {
		var widgets []dashboardWidget
		if err := json.Unmarshal(body.Widgets, &widgets); err != nil {
			httpError(w, 400, "widgets must be a JSON array")
			return
		}
		cfg.Widgets = widgets
	}
	cfg.ConfigVersion = dashboardConfigVersion
	// Validation fills the defaults in place, so what is stored below is the
	// config with W, H, aggregate and limit already settled.
	if msg := validateDashboard(&cfg); msg != "" {
		httpErrorCode(w, 400, "dashboard_invalid", msg)
		return
	}
	// Only a source the saver did not already have has to pass the viewer
	// check: a widget someone else put on a collection this saver cannot read
	// must survive a save that does not touch it.
	had := map[string]bool{}
	for _, src := range dashboardSources(stored.Widgets) {
		had[src] = true
	}
	for _, src := range dashboardSources(cfg.Widgets) {
		if !had[src] && !s.dashboardSourceOK(r, id, src) {
			httpErrorCode(w, 400, "dashboard_source", "That collection is not available here.")
			return
		}
	}

	widgetsJSON, err := json.Marshal(cfg.Widgets)
	if err != nil {
		httpError(w, 500, err.Error())
		return
	}
	ts := now()
	if _, err := s.db.Exec(`INSERT INTO dashboards (page_id, layout, widgets, variables, config_version, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(page_id) DO UPDATE SET layout = excluded.layout, widgets = excluded.widgets,
			variables = excluded.variables, config_version = excluded.config_version, updated_at = excluded.updated_at`,
		id, string(cfg.Layout), string(widgetsJSON), string(cfg.Variables), dashboardConfigVersion, ts); err != nil {
		httpError(w, 500, err.Error())
		return
	}
	if _, err := s.db.Exec(`UPDATE pages SET updated_at = ? WHERE id = ?`, ts, id); err != nil {
		httpError(w, 500, err.Error())
		return
	}
	u := requestUser(r)
	s.audit("human", u.ID, u.Name, "update_dashboard", id, ws, title)
	s.pagesChanged()
	// The open dashboard in other tabs reloads its config on this signal.
	s.rowsChanged(id)
	cfg.UpdatedAt = ts
	writeJSON(w, cfg)
}

// dashboardSourceOK is the viewer's check on a collection a widget reads: it
// must exist, be live, be a real collection, sit in the dashboard's own
// workspace, and be readable by the request. Every failure gives the same
// answer, so a caller cannot tell a missing page from a forbidden one.
func (s *Server) dashboardSourceOK(r *http.Request, dashID, src string) bool {
	var ws, typ string
	var live bool
	var collections int
	err := s.db.QueryRow(`SELECT p.workspace_id, p.type, p.trashed_at IS NULL,
		(SELECT COUNT(*) FROM collections c WHERE c.page_id = p.id)
		FROM pages p WHERE p.id = ?`, src).Scan(&ws, &typ, &live, &collections)
	if err != nil {
		return false
	}
	if typ != "collection" || !live || collections == 0 {
		return false
	}
	if ws != s.pageWorkspace(dashID) {
		return false
	}
	return s.canReadReq(r, src)
}
