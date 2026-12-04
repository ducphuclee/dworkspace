package server

// pageTypeSpec is what a page type needs beyond the pages row.
type pageTypeSpec struct {
	// init creates the type's side table row for a brand-new page; nil = none.
	init func(s *Server, pageID string) error
}

// pageTypes is the one list of page types the server knows. A new type goes
// here instead of into another if-chain in the create handler.
var pageTypes = map[string]pageTypeSpec{
	"doc":        {},
	"collection": {init: func(s *Server, id string) error { return s.createDefaultCollection(id) }},
	"dashboard":  {init: func(s *Server, id string) error { return s.createDefaultDashboard(id) }},
}

// normalizePageType maps anything unknown (and "") to "doc", so a typo in a
// request never creates a page of a type nobody can open.
func normalizePageType(t string) string {
	if _, ok := pageTypes[t]; ok {
		return t
	}
	return "doc"
}

// initPageType runs the type's init, if any.
func (s *Server) initPageType(typ, pageID string) error {
	if spec := pageTypes[typ]; spec.init != nil {
		return spec.init(s, pageID)
	}
	return nil
}
