package server

import (
	"encoding/json"
	"fmt"
	"strings"
)

// Choosing query_rows' columns, and a ceiling on its answer.
//
// Filtering a Tasks database by status at limit 500 answered 179k characters,
// another database 333k (Stockbook, 25/12) — past what an agent can take in one
// tool result, so the call failed outright on the agent's side. Two remedies:
// the agent says which properties it needs (fields), and an answer that is too
// large anyway is cut where it still fits, saying so and where to continue.

// queryRowsMaxChars is the most a query_rows answer may hold, in characters of
// JSON. Well under the result limits agents work with (the reported failures
// started around 100k), and still about 500 rows of a few short properties.
const queryRowsMaxChars = 60000

// rowExtras are row keys beside id, title and props that fields may name.
var rowExtras = map[string]bool{"icon": true, "cover": true, "tags": true, "position": true}

// resolveRowFields maps what the agent named to property ids (and the extra
// row keys). nil means "every field". A name that is neither a property id, a
// property name nor an extra key is refused, naming the properties there are:
// an answer silently missing a column is the worse outcome.
func (s *Server) resolveRowFields(collectionID string, fields []string) (map[string]bool, error) {
	if len(fields) == 0 {
		return nil, nil
	}
	schema, _, err := s.loadCollection(collectionID)
	if err != nil {
		return nil, err
	}
	ids := map[string]bool{}
	byName := map[string][]string{}
	var known []string
	for _, p := range schema {
		id, _ := p["id"].(string)
		if id == "" {
			continue
		}
		name, _ := p["name"].(string)
		ids[id] = true
		byName[strings.ToLower(strings.TrimSpace(name))] = append(byName[strings.ToLower(strings.TrimSpace(name))], id)
		known = append(known, fmt.Sprintf("%s (%s)", id, name))
	}
	keep := map[string]bool{}
	for _, f := range fields {
		f = strings.TrimSpace(f)
		switch {
		case f == "" || f == "id" || f == "title":
			// Always there.
		case ids[f]:
			keep[f] = true
		case rowExtras[f]:
			keep[f] = true
		case len(byName[strings.ToLower(f)]) == 1:
			keep[byName[strings.ToLower(f)][0]] = true
		case len(byName[strings.ToLower(f)]) > 1:
			return nil, fmt.Errorf("field %q names %d properties — use one of their ids: %s", f, len(byName[strings.ToLower(f)]), strings.Join(byName[strings.ToLower(f)], ", "))
		default:
			return nil, fmt.Errorf("unknown field %q — fields takes property ids (or names) from get_collection: %s; plus icon, cover, tags, position. id and title always come along",
				f, strings.Join(known, ", "))
		}
	}
	return keep, nil
}

// projectRows narrows each row to id, title, the extra keys named and the
// properties named.
func projectRows(rows []map[string]any, keep map[string]bool) []map[string]any {
	out := make([]map[string]any, len(rows))
	for i, r := range rows {
		row := map[string]any{"id": r["id"], "title": r["title"]}
		for k := range rowExtras {
			if keep[k] {
				row[k] = r[k]
			}
		}
		props := map[string]any{}
		if pm, ok := r["props"].(map[string]any); ok {
			for k, v := range pm {
				if keep[k] {
					props[k] = v
				}
			}
		}
		row["props"] = props
		out[i] = row
	}
	return out
}

// fitQueryAnswer is the query_rows answer as JSON, cut to queryRowsMaxChars.
//
// A cut answer keeps the rows from the front, at least one, and says so:
// truncated, how many rows it returned, the offset to continue from, and a
// sentence on how to ask for less. Rows are measured one by one, so the cut
// does not marshal the answer once per row it tries.
func fitQueryAnswer(rows []map[string]any, total, offset, limit int) (string, error) {
	whole := map[string]any{"rows": rows, "total": total, "offset": offset, "limit": limit}
	b, err := json.Marshal(whole)
	if err != nil {
		return "", err
	}
	if len([]rune(string(b))) <= queryRowsMaxChars {
		return string(b), nil
	}
	const room = queryRowsMaxChars - 1500 // the envelope and the note
	used, n := 0, 0
	for _, r := range rows {
		rb, err := json.Marshal(r)
		if err != nil {
			return "", err
		}
		size := len([]rune(string(rb))) + 1
		if n > 0 && used+size > room {
			break
		}
		used += size
		n++
	}
	cut := map[string]any{
		"rows": rows[:n], "total": total, "offset": offset, "limit": limit,
		"truncated": true, "returned": n, "next_offset": offset + n,
		"warning": fmt.Sprintf("Answer cut at ~%dk characters so it can be read: %d of the %d row(s) asked for are here. "+
			"Pass fields with only the property ids you need (title and id always come along), or continue with offset=%d.",
			queryRowsMaxChars/1000, n, len(rows), offset+n),
	}
	b, err = json.Marshal(cut)
	return string(b), err
}
