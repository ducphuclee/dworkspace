package server

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
)

// mcpArgSent reports whether a raw argument carries a value. An absent key and
// null both mean "not sent", so "widgets": null is the same as no widgets.
func mcpArgSent(raw json.RawMessage) bool {
	t := bytes.TrimSpace(raw)
	return len(t) > 0 && string(t) != "null"
}

// parseDashboardWidgets reads the widgets argument. Shape and limits are left to
// validateDashboard, which fills the defaults as it checks.
func parseDashboardWidgets(raw json.RawMessage) ([]dashboardWidget, error) {
	var widgets []dashboardWidget
	if err := json.Unmarshal(raw, &widgets); err != nil {
		return nil, fmt.Errorf("widgets must be an array of widget objects: %v", err)
	}
	if widgets == nil {
		widgets = []dashboardWidget{}
	}
	return widgets, nil
}

// checkDashboardConfig is saveDashboard's refusals without the write: the shape
// of the config, then the source of every widget that names one. Run before a
// new dashboard page exists, so a refused config leaves no empty page behind.
func (s *Server) checkDashboardConfig(u *user, ws string, cfg *dashboardConfig) error {
	if iss := validateDashboard(cfg); iss != nil {
		return iss
	}
	for _, src := range dashboardSources(cfg.Widgets) {
		if !s.dashboardSourceReadable(u, ws, src) {
			return errDashboardSource
		}
	}
	return nil
}

// refuseDashboardContent stops the prose tools at a dashboard. Its body is its
// widgets, so a Markdown write would land in a column nothing reads.
func (s *Server) refuseDashboardContent(pageID string) error {
	var typ string
	err := s.db.QueryRow(`SELECT type FROM pages WHERE id = ?`, pageID).Scan(&typ)
	if err == sql.ErrNoRows {
		return nil // the caller's own checks answer "not found"
	}
	if err != nil {
		return err
	}
	if typ == "dashboard" {
		return fmt.Errorf("page %s is a dashboard: its body is its widgets. Use set_dashboard.", pageID)
	}
	return nil
}

// mcpCreateDashboard makes a dashboard directly, the way mcpCreateDatabase makes
// a database: the same placement checks, and nothing is proposed. Every refusal
// comes before the page row is written.
func (s *Server) mcpCreateDashboard(u *user, title, parentID, wsID, icon string, widgets json.RawMessage) (string, error) {
	userID := u.ID
	if strings.TrimSpace(title) == "" {
		return "", fmt.Errorf("title is required")
	}
	var parent *string
	derived, what := "", ""
	if parentID != "" {
		if !s.canWrite(userID, parentID) {
			return "", fmt.Errorf("parent page %q not found", parentID)
		}
		var pws string
		var trashed sql.NullString
		if err := s.db.QueryRow(`SELECT workspace_id, trashed_at FROM pages WHERE id = ?`, parentID).Scan(&pws, &trashed); err != nil || trashed.Valid {
			return "", fmt.Errorf("parent page %q not found", parentID)
		}
		parent = &parentID
		// The parent fixes the workspace; wsID is the caller confirming it
		// meant that one (mcp_target.go).
		derived, what = pws, "the parent page"
	}
	workspaceID, err := s.mcpPlacementWorkspace(u, wsID, derived, what)
	if err != nil {
		return "", err
	}

	id := newID()
	// A new id has no config row yet, so this is the defaults.
	cfg, err := s.loadDashboard(id)
	if err != nil {
		return "", err
	}
	sent := mcpArgSent(widgets)
	if sent {
		if cfg.Widgets, err = parseDashboardWidgets(widgets); err != nil {
			return "", err
		}
		if err := s.checkDashboardConfig(u, workspaceID, &cfg); err != nil {
			return "", err
		}
	}

	ts := now()
	var pos float64
	if err := s.db.QueryRow(`SELECT COALESCE(MAX(position), 0) + 1 FROM pages WHERE parent_id IS ?`, parent).Scan(&pos); err != nil {
		return "", err
	}
	if _, err := s.db.Exec(`INSERT INTO pages (id, parent_id, title, icon, content, position, created_at, updated_at, type, props, workspace_id, owner_id, visibility) VALUES (?, ?, ?, ?, '[]', ?, ?, ?, 'dashboard', '{}', ?, ?, 'workspace')`,
		id, parent, title, icon, pos, ts, ts, workspaceID, userID); err != nil {
		return "", err
	}
	if err := s.createDefaultDashboard(id); err != nil {
		return "", err
	}
	n := 0
	if sent {
		saved, err := s.saveDashboard(u, id, cfg, "agent", u.Name+" (MCP)")
		if err != nil {
			return "", err
		}
		n = len(saved.Widgets)
	}
	s.audit("agent", userID, u.Name+" (MCP)", "create_page", id, workspaceID, title)
	s.reindexPage(id)
	s.pagesChanged()
	msg := fmt.Sprintf("Created dashboard %q with id %s", title, id)
	if sent {
		msg += fmt.Sprintf(" with %d widgets", n)
	}
	return msg, nil
}

// mcpSetDashboard replaces the widget list with the one sent, and the layout
// when one is sent. The list is the whole list, not a patch: an agent that
// edits the configuration that get_page returned sends back exactly that.
func (s *Server) mcpSetDashboard(u *user, pageID string, widgets, layout json.RawMessage) (string, error) {
	if _, _, ok := s.dashboardPage(pageID); !ok {
		return "", fmt.Errorf("page %s is not a dashboard", pageID)
	}
	if !mcpArgSent(widgets) && !mcpArgSent(layout) {
		return "", fmt.Errorf("widgets is required: the complete list of widgets, or [] to empty the dashboard")
	}
	cfg, err := s.loadDashboard(pageID)
	if err != nil {
		return "", err
	}
	if mcpArgSent(widgets) {
		if cfg.Widgets, err = parseDashboardWidgets(widgets); err != nil {
			return "", err
		}
	}
	if mcpArgSent(layout) {
		cfg.Layout = layout
	}
	saved, err := s.saveDashboard(u, pageID, cfg, "agent", u.Name+" (MCP)")
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("Dashboard %s saved with %d widgets.", pageID, len(saved.Widgets)), nil
}
