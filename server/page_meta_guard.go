package server

import (
	"database/sql"
	"encoding/json"
	"sort"
	"strings"
)

// The browser's guard against saving a stale copy of a page's header.
//
// The page header (title, description, tags, icon, cover) is edited in a
// browser that fetched the page once and keeps its own copy. An agent or a
// second tab can change the same field meanwhile. The browser used to save its
// edit of the old value without a word, and the newer value was gone — that is
// how an agent's description on a Stockbook task "did not update" (25/12).
//
// A save may now say which value it was editing:
//
//	PATCH /api/pages/{id}  {"description":"v1 edited","expect":{"description":"v1"}}
//
// If what is stored differs from what the save expected, nothing is written and
// the answer is 409 stale_meta with the current values, so the page can show
// them and the person can decide. A save without "expect" (a script, the API,
// an older client) writes as before: the guard is offered, not imposed.

// pageMetaExpect is what a save believes is stored. Only the fields it names
// are compared.
type pageMetaExpect struct {
	Title       *string   `json:"title"`
	Description *string   `json:"description"`
	Icon        *string   `json:"icon"`
	Cover       *string   `json:"cover"`
	Tags        *[]string `json:"tags"`
}

// pageMetaCurrent is what is stored, handed back with a refusal.
type pageMetaCurrent struct {
	Title       string   `json:"title"`
	Description string   `json:"description"`
	Icon        string   `json:"icon"`
	Cover       string   `json:"cover"`
	Tags        []string `json:"tags"`
}

// staleMeta compares a save's expectations with what is stored, inside the
// save's own transaction so nothing can land between the check and the write.
// It returns the fields that differ (empty when the save may go ahead) and the
// stored values.
func staleMeta(tx *sql.Tx, pageID string, raw json.RawMessage) (stale []string, current pageMetaCurrent, err error) {
	var exp pageMetaExpect
	if err := json.Unmarshal(raw, &exp); err != nil {
		return nil, current, err
	}
	var tags string
	if err := tx.QueryRow(`SELECT title, description, icon, cover, tags FROM pages WHERE id = ?`, pageID).
		Scan(&current.Title, &current.Description, &current.Icon, &current.Cover, &tags); err != nil {
		return nil, current, err
	}
	current.Tags = []string{}
	if tags != "" {
		json.Unmarshal([]byte(tags), &current.Tags)
	}
	if exp.Title != nil && *exp.Title != current.Title {
		stale = append(stale, "title")
	}
	if exp.Description != nil && !sameDescription(*exp.Description, current.Description) {
		stale = append(stale, "description")
	}
	if exp.Icon != nil && *exp.Icon != current.Icon {
		stale = append(stale, "icon")
	}
	if exp.Cover != nil && *exp.Cover != current.Cover {
		stale = append(stale, "cover")
	}
	if exp.Tags != nil && !sameTags(*exp.Tags, current.Tags) {
		stale = append(stale, "tags")
	}
	return stale, current, nil
}

// sameDescription allows for the server's own 2000-character cut: a browser
// that typed more holds the long text, the database the cut one.
func sameDescription(expected, stored string) bool {
	if expected == stored {
		return true
	}
	if r := []rune(expected); len(r) > 2000 {
		return string(r[:2000]) == stored
	}
	return false
}

// sameTags compares two tag lists the way the server stores them: normalised,
// case-insensitive, order ignored.
func sameTags(a, b []string) bool {
	key := func(in []string) string {
		var list []string
		json.Unmarshal(normalizeTags(in), &list)
		for i := range list {
			list[i] = strings.ToLower(list[i])
		}
		sort.Strings(list)
		return strings.Join(list, "\x00")
	}
	return key(a) == key(b)
}
