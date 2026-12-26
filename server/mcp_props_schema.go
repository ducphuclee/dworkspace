package server

import (
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"strings"
)

// Property writes from agents, checked against the database's schema.
//
// set_properties used to store any key and any value it was handed and answer
// "Set 1 property". On production 20 of 58 databases held properties outside
// their schema: Stockbook Tasks had 74 rows with priority "high" (the options
// are urgent, normal, someday), 7 with work_type "ba", and keys such as
// "title" and "\"deploy-env\"". All of it was stored, and none of it showed on
// a board, matched a filter or appeared in a view — the agent was told it had
// succeeded and never learnt otherwise.
//
// Every MCP path that writes properties (set_properties for one row or many,
// create_rows, create_page under a database) runs checkPropPatch first:
//
//   - A key or an option value that names exactly ONE property or option,
//     by id or by name, case-insensitive, becomes that id. An agent naturally
//     writes {"Status": "In progress"} — the names it handed out itself.
//     Nothing looser than that: "high" is not "urgent", and a name two
//     properties share is left alone.
//   - What still does not match is reported, naming the key or value and
//     listing the valid ones as `id (Name)`.
//
// By default ("warn") what does not match is still written exactly as given,
// and the report is appended AFTER the usual answer, so a client reading
// "Set N properties…" or {"created", "ids"} reads what it always read. With
// DWORKSPACE_STRICT_PROPS=1 ("enforce") the whole call is refused and nothing
// is written.
//
// The browser is not involved: its PATCH stays as it is, since picking a new
// option there adds it to the schema and sets it on the row in two requests.

// strictProps reports whether property writes that do not fit the schema are
// refused rather than written with a warning. Read on every call, so it can
// be switched without a rebuild and set per test.
func strictProps() bool { return os.Getenv("DWORKSPACE_STRICT_PROPS") == "1" }

// propSchema is one database's schema in the shape the check reads.
type propSchema struct {
	props []schemaProp
	byID  map[string]*schemaProp
}

type schemaProp struct {
	id, name, typ string
	options       []schemaOption // select and multiselect only
}

type schemaOption struct{ id, name string }

func propLabel(id, name string) string {
	if name == "" || name == id {
		return id
	}
	return id + " (" + name + ")"
}

func (p *schemaProp) label() string { return propLabel(p.id, p.name) }

func (p *schemaProp) optionList() string {
	if len(p.options) == 0 {
		return "none yet"
	}
	l := make([]string, len(p.options))
	for i, o := range p.options {
		l[i] = propLabel(o.id, o.name)
	}
	return strings.Join(l, ", ")
}

func (ps *propSchema) propList() string {
	l := make([]string, len(ps.props))
	for i := range ps.props {
		l[i] = ps.props[i].label()
	}
	return strings.Join(l, ", ")
}

// loadPropSchema reads the schema of the database collectionID. ok is false
// when collectionID is not a database — a page outside one has no schema to
// check against.
func (s *Server) loadPropSchema(collectionID string) (*propSchema, bool) {
	if collectionID == "" {
		return nil, false
	}
	raw, _, err := s.loadCollection(collectionID)
	if err != nil {
		return nil, false
	}
	ps := &propSchema{byID: map[string]*schemaProp{}}
	for _, p := range raw {
		id, _ := p["id"].(string)
		if id == "" {
			continue
		}
		sp := schemaProp{id: id}
		sp.name, _ = p["name"].(string)
		sp.typ, _ = p["type"].(string)
		if sp.typ == "select" || sp.typ == "multiselect" {
			sp.options = []schemaOption{}
			opts, _ := p["options"].([]any)
			for _, o := range opts {
				om, _ := o.(map[string]any)
				oid, _ := om["id"].(string)
				if oid == "" {
					continue
				}
				name, _ := om["name"].(string)
				sp.options = append(sp.options, schemaOption{oid, name})
			}
		}
		ps.props = append(ps.props, sp)
	}
	for i := range ps.props {
		ps.byID[ps.props[i].id] = &ps.props[i]
	}
	return ps, true
}

// rowCollection is the database a row belongs to: its parent.
func (s *Server) rowCollection(pageID string) string {
	var parentID string
	s.db.QueryRow(`SELECT COALESCE(parent_id, '') FROM pages WHERE id = ?`, pageID).Scan(&parentID)
	return parentID
}

// resolveKey finds the property a key names: its id exactly, otherwise the one
// property whose id or name equals it ignoring case. matches lists them all
// when there is not exactly one.
func (ps *propSchema) resolveKey(key string) (p *schemaProp, matches []*schemaProp) {
	if p, ok := ps.byID[key]; ok {
		return p, nil
	}
	k := strings.ToLower(strings.TrimSpace(key))
	for i := range ps.props {
		c := &ps.props[i]
		if strings.ToLower(c.id) == k || strings.ToLower(c.name) == k {
			matches = append(matches, c)
		}
	}
	if len(matches) == 1 {
		return matches[0], nil
	}
	return nil, matches
}

// resolveOption does the same for an option value of p.
func (p *schemaProp) resolveOption(v string) (id string, matches []schemaOption) {
	for _, o := range p.options {
		if o.id == v {
			return o.id, nil
		}
	}
	k := strings.ToLower(strings.TrimSpace(v))
	for _, o := range p.options {
		if strings.ToLower(o.id) == k || strings.ToLower(o.name) == k {
			matches = append(matches, o)
		}
	}
	if len(matches) == 1 {
		return matches[0].id, nil
	}
	return "", matches
}

// checkPropPatch resolves the keys and option values of patch against the
// schema of the database collectionID, in place, and returns what still does
// not fit it, one sentence each. Keys and values that do not fit are left in
// the patch exactly as given. A collectionID that is not a database checks
// nothing.
//
// It also wraps a single value written to a list-shaped property (relation,
// multiselect) into a one-element list. {"system": "abc"} is the obvious way
// to link one row to another and used to be stored just like that: the row
// still grouped and filtered, because both compare loosely, while every
// backrelation and rollup passed over it and the chip on the card stayed
// blank. The wrap comes after the option lookup, so {"tags": "Bug"} on a
// multiselect is stored as ["bug"].
//
// It queries the database: call it before tx.Begin(), since the pool holds a
// single connection.
func (s *Server) checkPropPatch(collectionID string, patch map[string]json.RawMessage) []string {
	ps, ok := s.loadPropSchema(collectionID)
	if !ok {
		return nil
	}
	var problems []string
	keys := make([]string, 0, len(patch))
	for k := range patch {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	// Keys first. Two keys that would land on the same property are both left
	// as they are: which of the two was meant is not something to guess.
	target := map[string][]string{} // property id -> the keys naming it
	for _, k := range keys {
		// A null removes exactly the key given, and never maps by name. That
		// is how what does not belong is cleaned up: {"title": null} removes a
		// stray key, in enforce mode too, and {"Status": null} removes the
		// stray "Status" a past agent wrote, not the real status beside it.
		if _, isID := ps.byID[k]; !isID && strings.TrimSpace(string(patch[k])) == "null" {
			continue
		}
		p, matches := ps.resolveKey(k)
		switch {
		case p != nil:
			target[p.id] = append(target[p.id], k)
		case len(matches) > 1:
			l := make([]string, len(matches))
			for i, m := range matches {
				l[i] = m.label()
			}
			problems = append(problems, fmt.Sprintf("property %q matches more than one property: %s; use the id", k, strings.Join(l, ", ")))
		default:
			problems = append(problems, fmt.Sprintf("property %q is not in this database; its properties: %s", k, ps.propList()))
		}
	}
	ids := make([]string, 0, len(target))
	for id := range target {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		names, p := target[id], ps.byID[id]
		if len(names) > 1 {
			q := make([]string, len(names))
			for i, n := range names {
				q[i] = fmt.Sprintf("%q", n)
			}
			problems = append(problems, fmt.Sprintf("%s all name %s; send it once", strings.Join(q, ", "), p.label()))
			continue
		}
		raw := patch[names[0]]
		if p.options != nil {
			var bad []string
			raw, bad = p.checkOptions(raw)
			problems = append(problems, bad...)
		}
		if p.typ == "relation" || p.typ == "multiselect" {
			var one string
			if json.Unmarshal(raw, &one) == nil && one != "" {
				if b, err := json.Marshal([]string{one}); err == nil {
					raw = b
				}
			}
		}
		delete(patch, names[0])
		patch[id] = raw
	}
	return problems
}

// checkOptions resolves an option value (a string, or a list of them for a
// multiselect) and reports the ones that are not options. null, "" and []
// clear the property and are always fine.
func (p *schemaProp) checkOptions(raw json.RawMessage) (json.RawMessage, []string) {
	notAnOption := func(v string, matches []schemaOption) string {
		if len(matches) > 1 {
			l := make([]string, len(matches))
			for i, o := range matches {
				l[i] = propLabel(o.id, o.name)
			}
			return fmt.Sprintf("%q matches more than one option of %s: %s; use the id", v, p.label(), strings.Join(l, ", "))
		}
		return fmt.Sprintf("%q is not an option of %s; options: %s. Add an option with update_schema first", v, p.label(), p.optionList())
	}
	if t := strings.TrimSpace(string(raw)); t == "null" || t == `""` || t == "[]" {
		return raw, nil
	}
	var one string
	if json.Unmarshal(raw, &one) == nil {
		id, matches := p.resolveOption(one)
		if id == "" {
			return raw, []string{notAnOption(one, matches)}
		}
		b, _ := json.Marshal(id)
		return b, nil
	}
	var many []string
	if json.Unmarshal(raw, &many) == nil {
		var problems []string
		out := make([]string, len(many))
		for i, v := range many {
			out[i] = v
			if id, matches := p.resolveOption(v); id != "" {
				out[i] = id
			} else {
				problems = append(problems, notAnOption(v, matches))
			}
		}
		b, _ := json.Marshal(out)
		return b, problems
	}
	return raw, []string{fmt.Sprintf("%s takes an option id, not %s; options: %s", p.label(), strings.TrimSpace(string(raw)), p.optionList())}
}

// propWarning is the text appended to an answer in warn mode.
func propWarning(problems []string) string {
	return "\n\nWARNING: written as given, but not part of this database's schema, so no board, filter or view will find it:\n- " +
		strings.Join(problems, "\n- ")
}

// propRefusal is the error in enforce mode.
func propRefusal(problems []string) error {
	return fmt.Errorf("properties do not fit the database schema, so nothing was changed (DWORKSPACE_STRICT_PROPS=1):\n- %s",
		strings.Join(problems, "\n- "))
}

// parsePropPatch reads a properties argument.
func parsePropPatch(properties json.RawMessage) (map[string]json.RawMessage, error) {
	if len(properties) == 0 {
		return nil, fmt.Errorf("properties is required")
	}
	var patch map[string]json.RawMessage
	if err := json.Unmarshal(properties, &patch); err != nil || patch == nil {
		return nil, fmt.Errorf("properties must be a JSON object")
	}
	return patch, nil
}

// prefixed puts a row's name in front of each of its problems, for the calls
// that write many rows.
func prefixed(prefix string, problems []string) []string {
	out := make([]string, len(problems))
	for i, p := range problems {
		out[i] = prefix + ": " + p
	}
	return out
}
