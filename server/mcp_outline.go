package server

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

// Reading a long page without swallowing it whole.
//
// get_page returned the entire page, always, with no cap anywhere on the path.
// That is right for most pages and ruinous for the tail: measured on a live
// instance of 173 pages, the median page renders to 1.3k characters — but the
// longest is 137k, some 34,000 tokens, and 16% are over 8k. An agent asked a
// question about one paragraph of the architecture notes had to load all of it.
//
// WHY NOT page_chunks. The chunk table already splits every page into passages
// with a heading path, maintained on every write, and it looks like exactly the
// right thing to read from. It is not: chunks.go builds them with
// blockPlainText, which keeps the words and drops everything else — no code
// fences, no table structure, no list markers, links reduced to their labels,
// images to nothing. That is correct for a search index, where only the words
// are searched, and wrong for a read, where an agent asking for the "Cursor"
// section of a setup document needs the JSON block intact. So the outline and
// the slicing are done here, on the block tree, the same source
// blocksToMarkdown renders from — and the one thing genuinely worth reusing
// from chunks.go is the heading PATH, which is the address an agent can say
// back.
//
// The cut is automatic, not opt-in. A parameter an agent has to know about is a
// parameter it will not use — the same lesson as the workspace tool two commits
// ago: an agent takes the move in front of it, so the default has to be the
// safe one. Over the threshold get_page answers with the outline and the first
// section, and says how to ask for the rest.

// outlineThreshold is where get_page stops handing back the whole page.
//
// 8000 CHARACTERS, counted as runes and not as bytes. The first version of this
// used len(), which is bytes, while the distribution it was chosen from was
// measured in characters — so on the instance it was built for, whose pages run
// at 1.148 bytes per character, the limit really bit at about 6965 and caught
// 35 pages rather than the 28 intended. Worse than the wrong number: a page of
// Vietnamese was abbreviated sooner than an English page of the same length,
// for no reason a reader could see. Runes make the limit mean the same thing in
// every language the instance is written in.
//
// 8000 is roughly 2000 tokens, and leaves about four fifths of pages untouched:
// the agent reading an ordinary note never learns this mechanism exists.
const outlineThreshold = 8000

// listDepthDefault is how far down the page tree list goes before it stops and
// says what is left. Two levels — the roots and what hangs directly off them —
// is the depth at which the answer is still a map rather than the territory.
const listDepthDefault = 2

// subtreeThreshold is where include_children stops concatenating and hands back
// a manifest instead.
//
// Higher than outlineThreshold on purpose: asking for the children IS asking
// for more, and a budget that punished that would just push agents into reading
// the pages one at a time, which costs more calls for the same words. 24000
// characters is about 6000 tokens, counted in runes for the reason above. On the
// instance measured, it leaves 54 of 62 sub-trees untouched and catches the
// eight that matter — the worst of which is 152,354 characters across 16 pages,
// some 38,000 tokens in a single answer.
const subtreeThreshold = 24000

// headingSep joins a heading path. Same separator as chunks.go, so the address
// an agent reads out of a search hit is the address section takes.
const headingSep = " › "

// subtreeNode is one page in a manifest: what it is called, what it costs, and
// the id to read it with.
type subtreeNode struct {
	ID    string
	Title string
	Depth int
	Chars int
}

// subtreeManifest is the include_children answer for a sub-tree too big to
// concatenate: the root page in full, then the shape of what hangs off it.
//
// The root comes back whole because it is usually the index page — the thing
// that says what the sub-pages ARE. A manifest without it is a list of titles
// and no reason to prefer any of them.
func subtreeManifest(root string, nodes []subtreeNode, total int) string {
	var b strings.Builder
	fmt.Fprintf(&b, "\n\n---\n\n%d sub-page(s), %s in all — more than one answer should carry, "+
		"so here is what is there rather than all of it:\n\n", len(nodes)-1, approxSize(total))
	for _, n := range nodes[1:] {
		title := n.Title
		if title == "" {
			title = "Untitled"
		}
		fmt.Fprintf(&b, "%s- %s (id: %s) — %s\n", strings.Repeat("  ", n.Depth-1), title, n.ID, approxSize(n.Chars))
	}
	b.WriteString("\nRead one with get_page(page_id) — a long one will answer with its outline. " +
		"list(kind: \"pages\", under: \"" + root + "\") gives the same shape without the sizes.\n")
	return b.String()
}

// pageSection is one heading and everything under it, down to the next heading
// of the same or a higher level.
type pageSection struct {
	Path   string // "Hợp đồng › Chấm dứt"
	Level  int
	Blocks []mdBlock
	// Chars is the size of this section rendered, so the outline can say what a
	// read would cost before the agent commits to it.
	Chars int
	// Num is the section's number in the outline (#1, #2, …), counting headed
	// sections in document order; 0 for the opening before the first heading.
	// Ord and Dups tell a path that occurs more than once apart: this is the
	// Ord-th of Dups sections with the same path. A page with "Thông tin Jira ›
	// Requirements" twice used to offer two identical paths and no way to pick
	// either (Stockbook, 25/12).
	Num, Ord, Dups int
}

// label is the path as the outline and the errors write it: the plain path,
// or the path with its ordinal when the same path occurs more than once.
func (s pageSection) label() string {
	if s.Dups > 1 {
		return fmt.Sprintf("%s [%d]", s.Path, s.Ord)
	}
	return s.Path
}

// lastHeading is the section's own heading, without the path above it.
func (s pageSection) lastHeading() string {
	name := s.Path
	if i := strings.LastIndex(name, headingSep); i >= 0 {
		name = name[i+len(headingSep):]
	}
	return name
}

// ref is how a section is named in a refusal: its number and its label, both
// of which section accepts.
func (s pageSection) ref() string {
	return fmt.Sprintf("#%d %q", s.Num, s.label())
}

// numberSections fills in Num, Ord and Dups.
func numberSections(secs []pageSection) {
	count := map[string]int{}
	for _, s := range secs {
		if s.Path != "" {
			count[strings.ToLower(s.Path)]++
		}
	}
	seen := map[string]int{}
	n := 0
	for i := range secs {
		if secs[i].Path == "" {
			continue
		}
		n++
		k := strings.ToLower(secs[i].Path)
		seen[k]++
		secs[i].Num, secs[i].Ord, secs[i].Dups = n, seen[k], count[k]
	}
}

// sectionsOf cuts a page into its headed sections.
//
// A section runs from its heading to the next heading at the same level or
// above — the way a reader understands a document, not the way the block list
// happens to be nested. Blocks before the first heading are a section too, with
// an empty path: dropping them would silently lose the opening paragraph, which
// is often the only summary a page has.
func sectionsOf(content []byte) []pageSection {
	var blocks []mdBlock
	if json.Unmarshal(content, &blocks) != nil {
		return nil
	}
	var out []pageSection
	var trail []string

	// Headings can arrive as siblings (what BlockNote writes) or as parents of
	// their own content (what an import can produce). Flattening first means the
	// cut below only has to handle one shape.
	var flat []mdBlock
	var flatten func(bs []mdBlock)
	flatten = func(bs []mdBlock) {
		for _, blk := range bs {
			if blk.Type == "heading" {
				kids := blk.Children
				blk.Children = nil
				flat = append(flat, blk)
				flatten(kids)
				continue
			}
			flat = append(flat, blk)
		}
	}
	flatten(blocks)

	cur := pageSection{}
	push := func() {
		if len(cur.Blocks) == 0 && cur.Path == "" {
			return
		}
		var b strings.Builder
		renderBlocks(&b, cur.Blocks, 0)
		cur.Chars = utf8.RuneCountInString(b.String())
		out = append(out, cur)
	}
	for _, blk := range flat {
		if blk.Type != "heading" {
			cur.Blocks = append(cur.Blocks, blk)
			continue
		}
		push()
		level := intProp(blk.Props, "level", 1)
		if level < 1 {
			level = 1
		}
		if level > 6 {
			level = 6
		}
		text := strings.TrimSpace(renderInline(blk.Content))
		if level > len(trail) {
			trail = append(trail, text)
		} else {
			trail = append(trail[:level-1], text)
		}
		cur = pageSection{Path: strings.Join(trail, headingSep), Level: level, Blocks: []mdBlock{blk}}
	}
	push()
	numberSections(out)
	return out
}

// renderSection is the markdown of one section.
func renderSection(sec pageSection) string {
	var b strings.Builder
	renderBlocks(&b, sec.Blocks, 0)
	return strings.TrimRight(b.String(), "\n")
}

// outlineOf renders the heading tree with the cost of each section.
//
// The sizes are the point. An outline that only lists headings makes an agent
// guess which one is worth opening; one that says "~14.2k" next to it turns
// that into a decision. Sizes are rounded, because a figure like 14237 invites
// arithmetic nobody needs.
func outlineOf(title string, secs []pageSection) string {
	var b strings.Builder
	total := 0
	for _, s := range secs {
		total += s.Chars
	}
	fmt.Fprintf(&b, "# %s — outline (%s in %d section(s))\n\n", title, approxSize(total), len(secs))
	for _, s := range secs {
		if s.Path == "" {
			fmt.Fprintf(&b, "- (opening, before the first heading) — %s\n", approxSize(s.Chars))
			continue
		}
		// The LAST heading is the one being listed; the path above it is already
		// visible from the indentation. A repeated path carries its ordinal, and
		// every entry its number, so each one can be asked for.
		name := s.lastHeading()
		if s.Dups > 1 {
			name = fmt.Sprintf("%s [%d]", name, s.Ord)
		}
		fmt.Fprintf(&b, "%s- %s — %s — #%d\n", strings.Repeat("  ", s.Level-1), name, approxSize(s.Chars), s.Num)
	}
	b.WriteString("\nRead one with get_page(page_id, section: \"…\"), naming its number as listed " +
		"(e.g. \"#1\") or its full path, e.g. \"" + exampleSectionPath(secs) + "\". " +
		"A path that occurs more than once takes its [n], e.g. \"… [2]\". " +
		"Pass section: \"*\" to read the whole page anyway.\n")
	return b.String()
}

// pageReadout is what get_page hands back for an ordinary page.
//
// The order of the checks is the design. An explicit ask — outline, or a named
// section — is answered exactly, however long or short the page is; the
// abbreviation only ever applies to a call that asked for nothing in
// particular, which is the call that used to return 137k characters.
func pageReadout(p *page, outline bool, section string) (string, error) {
	head := "# "
	if p.Icon != "" {
		head += p.Icon + " "
	}
	title := p.Title
	if title == "" {
		title = "Untitled"
	}
	head += title

	full := blocksToMarkdown(p.Content)
	if outline || (section == "" && utf8.RuneCountInString(full) > outlineThreshold) {
		secs := sectionsOf(p.Content)
		// A long page with no headings cannot be abbreviated into anything
		// useful, and an outline of one line would be a worse answer than the
		// page. Handing it over whole is the honest outcome.
		if headedCount(secs) == 0 {
			if outline {
				return head + "\n\n(this page has no headings, so there is no outline — " +
					approxSize(utf8.RuneCountInString(full)) + " in all)\n", nil
			}
			return head + "\n\n" + full, nil
		}
		out := head + "\n\n" + outlineOf(title, secs)
		if !outline {
			// The opening comes along uninvited, because it is usually the summary
			// and an outline without it makes the agent spend a second call to
			// learn what the page is even about.
			for _, s := range secs {
				if s.Path == "" && s.Chars > 0 {
					out += "\n" + renderSection(s) + "\n"
					break
				}
			}
		}
		return out, nil
	}
	if section != "" && section != "*" {
		secs := sectionsOf(p.Content)
		sec, err := findSection(secs, section)
		if err != nil {
			return "", err
		}
		return head + "\n\n" + renderSection(sec) + "\n", nil
	}
	return head + "\n\n" + full, nil
}

// headedCount counts the sections that came from a heading — the opening block
// before the first one is a section, but it is not an outline entry.
func headedCount(secs []pageSection) int {
	n := 0
	for _, s := range secs {
		if s.Path != "" {
			n++
		}
	}
	return n
}

// exampleSectionPath picks a real path for the hint, so the example an agent
// copies is one that actually resolves — with its [n] when the path occurs
// more than once, since the bare path would then be refused.
func exampleSectionPath(secs []pageSection) string {
	for _, s := range secs {
		if s.Path != "" {
			return s.label()
		}
	}
	return ""
}

func approxSize(n int) string {
	if n < 1000 {
		return fmt.Sprintf("%d chars", n)
	}
	return fmt.Sprintf("~%.1fk chars", float64(n)/1000)
}

// findSection resolves what the agent said to a section.
//
// The full path is the canonical form, but an agent that read "Cursor" off a
// search hit should not have to reconstruct "Kết nối › Cursor" to open it — so
// a unique match on the last heading alone is accepted too. Ambiguity is
// refused rather than guessed: two sections called "Overview" in one document
// is exactly the situation where picking one silently is worst.
//
// Every section can also be named by its number from the outline ("#5"), and a
// path or a heading that occurs more than once by its ordinal
// ("Thông tin Jira › Requirements [2]", "Requirements [2]"). Without those, a
// page with the same path twice could not be read section by section at all:
// the refusal listed two identical paths, and the full path silently gave the
// first. What the agent says is tried in this order: a path, a path with its
// ordinal, a last heading, a last heading with its ordinal, a number — so a
// heading that is itself called "1" is still that heading, and "#1" is always
// the first section.
func findSection(secs []pageSection, want string) (pageSection, error) {
	want = strings.TrimSpace(want)
	var headed []pageSection
	for _, s := range secs {
		if s.Path != "" {
			headed = append(headed, s)
		}
	}
	if len(headed) == 0 {
		return pageSection{}, fmt.Errorf("this page has no headings, so it has no sections to ask for — read it without section")
	}
	refs := func(list []pageSection) string {
		out := make([]string, len(list))
		for i, s := range list {
			out[i] = s.ref()
		}
		return strings.Join(out, ", ")
	}
	ambiguous := func(list []pageSection) error {
		return fmt.Errorf("%q names %d sections on this page — say which by its number or by the path with its [n]: %s",
			want, len(list), refs(list))
	}

	// A path, said exactly.
	var hits []pageSection
	for _, s := range headed {
		if strings.EqualFold(s.Path, want) {
			hits = append(hits, s)
		}
	}
	if len(hits) == 1 {
		return hits[0], nil
	}
	if len(hits) > 1 {
		return pageSection{}, ambiguous(hits)
	}
	// A path with its ordinal, as the outline writes a repeated one.
	for _, s := range headed {
		if s.Dups > 1 && strings.EqualFold(s.label(), want) {
			return s, nil
		}
	}
	// The last heading alone.
	for _, s := range headed {
		if strings.EqualFold(s.lastHeading(), want) {
			hits = append(hits, s)
		}
	}
	if len(hits) == 1 {
		return hits[0], nil
	}
	if len(hits) > 1 {
		return pageSection{}, ambiguous(hits)
	}
	// The last heading with its ordinal: the n-th section with that heading.
	if m := ordinalSuffix.FindStringSubmatch(want); m != nil {
		n, _ := strconv.Atoi(m[2])
		var same []pageSection
		for _, s := range headed {
			if strings.EqualFold(s.lastHeading(), strings.TrimSpace(m[1])) {
				same = append(same, s)
			}
		}
		if n >= 1 && n <= len(same) {
			return same[n-1], nil
		}
	}
	// A number from the outline.
	if m := sectionNumber.FindStringSubmatch(want); m != nil {
		n, _ := strconv.Atoi(m[1])
		if n >= 1 && n <= len(headed) {
			return headed[n-1], nil
		}
		return pageSection{}, fmt.Errorf("there is no section #%d — this page has #1 to #%d: %s", n, len(headed), refs(headed))
	}
	return pageSection{}, fmt.Errorf("no section called %q on this page. It has: %s", want, refs(headed))
}

var (
	ordinalSuffix = regexp.MustCompile(`^(.+?)\s*\[(\d+)\]$`)
	sectionNumber = regexp.MustCompile(`^#?\s*(\d+)$`)
)
