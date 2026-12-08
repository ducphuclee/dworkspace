package server

import (
	"encoding/json"
	"errors"
	"net/http"
)

// errDashboardSource is the one answer for a collection a saver may not use,
// whether it is missing or forbidden: the caller cannot tell the two apart.
var errDashboardSource = errors.New("That collection is not available here.")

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
	if _, _, ok := s.dashboardPage(id); !ok {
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
	u := requestUser(r)
	saved, err := s.saveDashboard(u, id, cfg, "human", u.Name)
	if err != nil {
		var issue *dashIssue
		switch {
		case errors.As(err, &issue):
			data := map[string]any{"reason": issue.Code}
			for k, v := range issue.Params {
				data[k] = v
			}
			httpErrorData(w, 400, "dashboard_invalid", issue.Message, data)
		case errors.Is(err, errDashboardSource):
			httpErrorCode(w, 400, "dashboard_source", errDashboardSource.Error())
		default:
			httpError(w, 500, err.Error())
		}
		return
	}
	writeJSON(w, saved)
}

// saveDashboard validates next (validateDashboard fills defaults), checks that
// every source NEW compared with the stored config passes
// dashboardSourceReadable, upserts the row, bumps pages.updated_at, writes the
// audit entry, then pagesChanged() and rowsChanged(pageID). Errors are a
// *dashIssue, errDashboardSource, or a DB error. Returns what is stored.
func (s *Server) saveDashboard(u *user, pageID string, next dashboardConfig, actorType, actorName string) (dashboardConfig, error) {
	ws, title, ok := s.dashboardPage(pageID)
	if !ok {
		return dashboardConfig{}, errors.New("not a dashboard")
	}
	stored, err := s.loadDashboard(pageID)
	if err != nil {
		return dashboardConfig{}, err
	}
	next.ConfigVersion = dashboardConfigVersion
	// Validation fills the defaults in place, so what is stored below is the
	// config with W, H, aggregate and limit already settled.
	if iss := validateDashboard(&next); iss != nil {
		return dashboardConfig{}, iss
	}
	// Only a source the saver did not already have has to pass the viewer
	// check: a widget someone else put on a collection this saver cannot read
	// must survive a save that does not touch it.
	had := map[string]bool{}
	for _, src := range dashboardSources(stored.Widgets) {
		had[src] = true
	}
	for _, src := range dashboardSources(next.Widgets) {
		if !had[src] && !s.dashboardSourceReadable(u, ws, src) {
			return dashboardConfig{}, errDashboardSource
		}
	}

	widgetsJSON, err := json.Marshal(next.Widgets)
	if err != nil {
		return dashboardConfig{}, err
	}
	ts := now()
	if _, err := s.db.Exec(`INSERT INTO dashboards (page_id, layout, widgets, variables, config_version, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(page_id) DO UPDATE SET layout = excluded.layout, widgets = excluded.widgets,
			variables = excluded.variables, config_version = excluded.config_version, updated_at = excluded.updated_at`,
		pageID, string(next.Layout), string(widgetsJSON), string(next.Variables), dashboardConfigVersion, ts); err != nil {
		return dashboardConfig{}, err
	}
	if _, err := s.db.Exec(`UPDATE pages SET updated_at = ? WHERE id = ?`, ts, pageID); err != nil {
		return dashboardConfig{}, err
	}
	s.audit(actorType, u.ID, actorName, "update_dashboard", pageID, ws, title)
	s.pagesChanged()
	// The open dashboard in other tabs reloads its config on this signal.
	s.rowsChanged(pageID)
	next.UpdatedAt = ts
	return next, nil
}

// dashboardSourceReadable is the viewer's check on a collection a widget
// reads: it must exist, be live, be a real collection with a collections row,
// sit in the dashboard's own workspace dashWS, and be readable by u. Every
// failure gives the same answer, so a caller cannot tell a missing page from
// a forbidden one.
func (s *Server) dashboardSourceReadable(u *user, dashWS, src string) bool {
	if u == nil {
		return false
	}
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
	// The source sits in dashWS, so checking its workspace's credential rule
	// is the same as checking the request's (canReadReq).
	if ws != dashWS {
		return false
	}
	return s.canRead(u.ID, src) && s.credentialMayEnter(u, ws)
}

// dashboardSourceOK is dashboardSourceReadable for a request on a dashboard.
func (s *Server) dashboardSourceOK(r *http.Request, dashID, src string) bool {
	return s.dashboardSourceReadable(requestUser(r), s.pageWorkspace(dashID), src)
}
