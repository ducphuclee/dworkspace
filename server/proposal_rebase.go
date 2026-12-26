package server

import (
	"bytes"
	"encoding/json"
)

// rebaseEditProposal lets an edit proposal be published over a page whose
// header moved on since — as long as it moved on in fields the proposal does
// not change.
//
// An edit proposal is a whole revision of the page: title and body, and also
// icon, cover, description, tags and properties, copied from the page when the
// proposal was made (a reviewer may change any of them). Publishing used to
// require the page to be byte-for-byte what it was then. For a document that is
// fair; for a task it meant the body an agent proposed could never be
// published: the task's status changed (the agent set it, or somebody moved the
// card), and Publish answered "canonical page changed since this proposal was
// created" for good. That is one of the ways a task's body "did not update"
// (Stockbook, 25/12). Publishing anyway, on the other hand, would have written
// the old status back over the new one.
//
// So the merge is three-way, field by field, against the page as it was when
// the proposal was made (its original snapshot):
//
//   - title, body and type must be unchanged since then — those are what the
//     proposal is about, and a reviewer has to see a body that moved on;
//   - a header field the proposal leaves as it was takes the page's current
//     value;
//   - a field the proposal changes takes the proposal's value if the page
//     still has the old one, and is a conflict if both changed it;
//   - properties are merged the same way key by key, so a proposal that sets
//     one property does not undo a card move on another.
//
// The second result is false when the proposal cannot be rebased: no snapshot
// to compare with, title or body changed, or a field changed on both sides.
func rebaseEditProposal(p pageChangeProposal, title, content, pageType, icon, cover, description, tags, props string) (pageChangeProposal, bool) {
	if p.Kind != proposalKindEdit || len(p.OriginalSnapshot) == 0 {
		return p, false
	}
	var base struct {
		Icon        string          `json:"icon"`
		Cover       string          `json:"cover"`
		Description string          `json:"description"`
		Tags        []string        `json:"tags"`
		Props       json.RawMessage `json:"props"`
	}
	if json.Unmarshal(p.OriginalSnapshot, &base) != nil {
		return p, false
	}
	if base.Tags == nil {
		base.Tags = []string{}
	}
	baseTags, _ := json.Marshal(base.Tags)
	baseProps := string(compactJSON(base.Props, "{}"))
	// Title, body and type as they are now, with the header as it was: if that
	// is the page the proposal was made from, only the header moved.
	if pageRevisionHash(title, content, pageType, base.Icon, base.Cover, base.Description, string(baseTags), baseProps) != p.BaseHash {
		return p, false
	}

	var currentTags []string
	if json.Unmarshal([]byte(tags), &currentTags) != nil || currentTags == nil {
		currentTags = []string{}
	}
	pick := func(baseV, proposed, current string) (string, bool) {
		switch {
		case proposed == baseV:
			return current, true
		case current == baseV || current == proposed:
			return proposed, true
		}
		return "", false
	}
	out := p
	var ok bool
	if out.ProposedIcon, ok = pick(base.Icon, p.ProposedIcon, icon); !ok {
		return p, false
	}
	if out.ProposedCover, ok = pick(base.Cover, p.ProposedCover, cover); !ok {
		return p, false
	}
	if out.ProposedDesc, ok = pick(base.Description, p.ProposedDesc, description); !ok {
		return p, false
	}
	switch {
	case sameTags(p.ProposedTags, base.Tags):
		out.ProposedTags = currentTags
	case sameTags(currentTags, base.Tags) || sameTags(currentTags, p.ProposedTags):
	default:
		return p, false
	}
	merged, ok := mergePropsThreeWay(compactJSON(base.Props, "{}"), compactJSON(p.ProposedProps, "{}"), compactJSON(json.RawMessage(props), "{}"))
	if !ok {
		return p, false
	}
	out.ProposedProps = merged
	return out, true
}

// mergePropsThreeWay merges a proposal's properties into the page's current
// ones, key by key, against the properties the proposal started from.
func mergePropsThreeWay(base, proposed, current json.RawMessage) (json.RawMessage, bool) {
	var b, p, c map[string]json.RawMessage
	if json.Unmarshal(base, &b) != nil || json.Unmarshal(proposed, &p) != nil || json.Unmarshal(current, &c) != nil {
		return nil, false
	}
	same := func(x, y json.RawMessage) bool {
		return bytes.Equal(compactJSON(x, "null"), compactJSON(y, "null"))
	}
	out := map[string]json.RawMessage{}
	keys := map[string]bool{}
	for k := range b {
		keys[k] = true
	}
	for k := range p {
		keys[k] = true
	}
	for k := range c {
		keys[k] = true
	}
	for k := range keys {
		bv, pv, cv := b[k], p[k], c[k]
		var v json.RawMessage
		switch {
		case same(pv, bv):
			v = cv
		case same(cv, bv) || same(cv, pv):
			v = pv
		default:
			return nil, false
		}
		if v != nil && string(compactJSON(v, "null")) != "null" {
			out[k] = v
		}
	}
	m, err := json.Marshal(out)
	if err != nil {
		return nil, false
	}
	return m, true
}

// compactJSON is raw without insignificant whitespace, or def when empty or
// not JSON at all.
func compactJSON(raw json.RawMessage, def string) json.RawMessage {
	if len(bytes.TrimSpace(raw)) == 0 {
		return json.RawMessage(def)
	}
	var buf bytes.Buffer
	if json.Compact(&buf, raw) != nil {
		return json.RawMessage(def)
	}
	return buf.Bytes()
}
