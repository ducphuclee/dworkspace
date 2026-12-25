package server

import (
	"fmt"
	"strings"
	"testing"
)

// i18n-ok-file: the fixture headings are German on purpose. A heading path is
// addressed by the agent saying it back, and findSection matches with
// EqualFold — so the fixtures have to carry characters where case folding is
// not a byte operation ("Überblick" / "überblick"), and where the " › "
// separator sits between multi-byte text. An ASCII fixture would exercise the
// separator and the fold on the easy path only, which is the path that was
// never going to break.

// Reading without swallowing the page whole.
//
// get_page had no cap of any kind. Most pages are small — measured on a live
// instance of 173, the median renders to 1.3k characters — so nothing looked
// wrong. The tail is where it hurts: the longest page is 137k characters, about
// 34,000 tokens, and an agent that wanted one paragraph of it had to take all
// of it or nothing.
//
// The tests below pin the two halves of the fix: the outline is a real map of
// the page (not a list of headings with no sense of scale), and the
// abbreviation fires on its own, because a parameter an agent has to know about
// is a parameter it will not use.

// longPage builds a page with headings and enough text to cross the threshold.
func longPage(t *testing.T, s *Server, ws, uid, id string) {
	t.Helper()
	filler := strings.Repeat("Der Vertrag endet zum Quartalsende. ", 120) // ~4.3k each
	blocks := []string{
		`{"type":"paragraph","content":[{"type":"text","text":"Was dieses Dokument regelt."}]}`,
		`{"type":"heading","props":{"level":1},"content":[{"type":"text","text":"Vertrag"}]}`,
		`{"type":"heading","props":{"level":2},"content":[{"type":"text","text":"Kündigung"}]}`,
		fmt.Sprintf(`{"type":"paragraph","content":[{"type":"text","text":%q}]}`, filler),
		`{"type":"heading","props":{"level":2},"content":[{"type":"text","text":"Zahlung"}]}`,
		fmt.Sprintf(`{"type":"paragraph","content":[{"type":"text","text":%q}]}`, filler),
		`{"type":"heading","props":{"level":1},"content":[{"type":"text","text":"Anhang"}]}`,
		`{"type":"paragraph","content":[{"type":"text","text":"Nur eine Zeile."}]}`,
	}
	content := "[" + strings.Join(blocks, ",") + "]"
	if _, err := s.db.Exec(`INSERT INTO pages (id, title, content, position, created_at, updated_at, workspace_id, owner_id, visibility)
		VALUES (?, 'Vertragsunterlagen', ?, 0, ?, ?, ?, ?, 'workspace')`, id, content, now(), now(), ws, uid); err != nil {
		t.Fatalf("insert page: %v", err)
	}
}

func readPage(t *testing.T, s *Server, id string, outline bool, section string) string {
	t.Helper()
	p, err := s.getPage(id)
	if err != nil {
		t.Fatalf("get page: %v", err)
	}
	out, err := pageReadout(p, outline, section)
	if err != nil {
		t.Fatalf("readout: %v", err)
	}
	return out
}

// The whole point: asking for nothing in particular no longer costs the page.
func TestALongPageComesBackAsAnOutline(t *testing.T) {
	s := testServer(t)
	uid, _ := signedIn(t, s, "a@example.com")
	ws := soleWorkspace(t, s, uid)
	longPage(t, s, ws, uid, "p1")

	out := readPage(t, s, "p1", false, "")
	if len(out) > outlineThreshold {
		t.Errorf("the abbreviated answer is %d chars, no better than the page", len(out))
	}
	for _, want := range []string{"Vertrag", "Kündigung", "Zahlung", "Anhang"} {
		if !strings.Contains(out, want) {
			t.Errorf("the outline is missing the %q section:\n%s", want, out)
		}
	}
	// The body of a section must NOT be there — that is the whole saving.
	if strings.Contains(out, "Quartalsende") {
		t.Errorf("the outline carries the section bodies it was supposed to replace:\n%s", out)
	}
	// The opening comes along: it is usually the only summary a page has, and
	// without it the agent spends a second call learning what the page is about.
	if !strings.Contains(out, "Was dieses Dokument regelt") {
		t.Errorf("the opening paragraph was dropped:\n%s", out)
	}
	// And it says how to go on, with a path that actually resolves.
	if !strings.Contains(out, "section") {
		t.Errorf("the outline does not say how to read a section:\n%s", out)
	}
}

// An outline of bare headings makes an agent guess which one is worth opening.
// The sizes are what turn it into a decision.
func TestTheOutlineSaysWhatEachSectionCosts(t *testing.T) {
	s := testServer(t)
	uid, _ := signedIn(t, s, "a@example.com")
	ws := soleWorkspace(t, s, uid)
	longPage(t, s, ws, uid, "p1")

	out := readPage(t, s, "p1", true, "")
	if !strings.Contains(out, "k chars") {
		t.Errorf("no section sizes, so there is nothing to choose on:\n%s", out)
	}
	// Anhang is one line; Kündigung is thousands. If both printed the same the
	// figures would be decoration.
	if strings.Count(out, "k chars") < 2 {
		t.Errorf("the big sections are not distinguished from the small ones:\n%s", out)
	}
}

// Reading one section gives the section, and nothing either side of it.
func TestASectionReadReturnsOnlyThatSection(t *testing.T) {
	s := testServer(t)
	uid, _ := signedIn(t, s, "a@example.com")
	ws := soleWorkspace(t, s, uid)
	longPage(t, s, ws, uid, "p1")

	out := readPage(t, s, "p1", false, "Vertrag › Kündigung")
	if !strings.Contains(out, "Kündigung") || !strings.Contains(out, "Quartalsende") {
		t.Errorf("the section body is missing:\n%s", out)
	}
	if strings.Contains(out, "Zahlung") || strings.Contains(out, "Anhang") {
		t.Errorf("the read spilled into the neighbouring sections:\n%s", out)
	}
}

// An agent that read a heading off a search hit should not have to reconstruct
// the path above it to open it.
func TestTheLastHeadingAloneIsEnoughWhenItIsUnambiguous(t *testing.T) {
	s := testServer(t)
	uid, _ := signedIn(t, s, "a@example.com")
	ws := soleWorkspace(t, s, uid)
	longPage(t, s, ws, uid, "p1")

	out := readPage(t, s, "p1", false, "Zahlung")
	if !strings.Contains(out, "Quartalsende") {
		t.Errorf("a unique heading was not accepted on its own:\n%s", out)
	}
}

// Two sections of the same name is exactly where guessing is worst.
func TestARepeatedHeadingIsRefusedRatherThanGuessed(t *testing.T) {
	s := testServer(t)
	uid, _ := signedIn(t, s, "a@example.com")
	ws := soleWorkspace(t, s, uid)
	content := `[{"type":"heading","props":{"level":1},"content":[{"type":"text","text":"A"}]},
		{"type":"heading","props":{"level":2},"content":[{"type":"text","text":"Überblick"}]},
		{"type":"paragraph","content":[{"type":"text","text":"eins"}]},
		{"type":"heading","props":{"level":1},"content":[{"type":"text","text":"B"}]},
		{"type":"heading","props":{"level":2},"content":[{"type":"text","text":"Überblick"}]},
		{"type":"paragraph","content":[{"type":"text","text":"zwei"}]}]`
	if _, err := s.db.Exec(`INSERT INTO pages (id, title, content, position, created_at, updated_at, workspace_id, owner_id, visibility)
		VALUES ('p1', 'Doppelt', ?, 0, ?, ?, ?, ?, 'workspace')`, content, now(), now(), ws, uid); err != nil {
		t.Fatalf("insert: %v", err)
	}
	p, _ := s.getPage("p1")
	_, err := pageReadout(p, false, "Überblick")
	if err == nil {
		t.Fatal("an ambiguous section name was resolved silently")
	}
	// Both candidates named, or the agent cannot choose.
	if !strings.Contains(err.Error(), "A › Überblick") || !strings.Contains(err.Error(), "B › Überblick") {
		t.Errorf("the refusal does not name the candidates: %v", err)
	}
}

// A short page is untouched. The agent reading an ordinary note should never
// find out this mechanism exists.
func TestAShortPageIsStillReturnedWhole(t *testing.T) {
	s := testServer(t)
	uid, _ := signedIn(t, s, "a@example.com")
	ws := soleWorkspace(t, s, uid)
	indexedPage(t, s, ws, uid, "p1", "Kurz", "Nur ein kurzer Absatz.")

	out := readPage(t, s, "p1", false, "")
	if !strings.Contains(out, "Nur ein kurzer Absatz") {
		t.Errorf("a short page was abbreviated:\n%s", out)
	}
	if strings.Contains(out, "outline") {
		t.Errorf("a short page got an outline it does not need:\n%s", out)
	}
}

// "*" is the way out for an agent that really does want all of it.
func TestAStarReadsTheWholeLongPage(t *testing.T) {
	s := testServer(t)
	uid, _ := signedIn(t, s, "a@example.com")
	ws := soleWorkspace(t, s, uid)
	longPage(t, s, ws, uid, "p1")

	out := readPage(t, s, "p1", false, "*")
	if len(out) < outlineThreshold {
		t.Errorf("section \"*\" did not return the whole page (%d chars)", len(out))
	}
	if !strings.Contains(out, "Quartalsende") {
		t.Errorf("the body is missing from a full read:\n%s", out)
	}
}

// A long page with no headings cannot be abbreviated into anything useful, and
// an outline of one line would be a worse answer than the page itself.
func TestALongPageWithoutHeadingsIsStillReturnedWhole(t *testing.T) {
	s := testServer(t)
	uid, _ := signedIn(t, s, "a@example.com")
	ws := soleWorkspace(t, s, uid)
	body := strings.Repeat("Ein Absatz ohne jede Überschrift. ", 400)
	indexedPage(t, s, ws, uid, "p1", "Fließtext", body)

	out := readPage(t, s, "p1", false, "")
	if !strings.Contains(out, "Ein Absatz ohne jede Überschrift") {
		t.Errorf("a headingless page was cut to nothing:\n%s", out)
	}
}

// Sections must survive as MARKDOWN, not as the plain text the search index
// keeps. This is the reason the outline is built from the block tree and not
// from page_chunks, which drops code fences, list markers and link targets.
func TestASectionKeepsItsFormatting(t *testing.T) {
	s := testServer(t)
	uid, _ := signedIn(t, s, "a@example.com")
	ws := soleWorkspace(t, s, uid)
	content := `[{"type":"heading","props":{"level":1},"content":[{"type":"text","text":"Einrichtung"}]},
		{"type":"codeBlock","props":{"language":"json"},"content":[{"type":"text","text":"{\"url\": \"https://example.test\"}"}]},
		{"type":"bulletListItem","content":[{"type":"text","text":"Erster Punkt"}]}]`
	if _, err := s.db.Exec(`INSERT INTO pages (id, title, content, position, created_at, updated_at, workspace_id, owner_id, visibility)
		VALUES ('p1', 'Setup', ?, 0, ?, ?, ?, ?, 'workspace')`, content, now(), now(), ws, uid); err != nil {
		t.Fatalf("insert: %v", err)
	}
	out := readPage(t, s, "p1", false, "Einrichtung")
	if !strings.Contains(out, "```json") {
		t.Errorf("the code fence was flattened away — the section is unusable for setup instructions:\n%s", out)
	}
	if !strings.Contains(out, "- Erster Punkt") {
		t.Errorf("the list marker was lost:\n%s", out)
	}
}

// include_children was the half left undone: it concatenated a whole sub-tree
// with no cap at all. Measured on the live instance, the biggest root comes to
// 152,354 characters across 16 pages — roughly 38,000 tokens in one answer.
func bigSubtree(t *testing.T, s *Server, ws, uid string) {
	t.Helper()
	filler := strings.Repeat("Ein Absatz über Zinsswaps und Fristen. ", 250) // ~9.5k each
	mk := func(id, title string, parent any, body string) {
		content := fmt.Sprintf(`[{"type":"paragraph","content":[{"type":"text","text":%q}]}]`, body)
		if _, err := s.db.Exec(`INSERT INTO pages (id, parent_id, title, content, position, created_at, updated_at, workspace_id, owner_id, visibility)
			VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, 'workspace')`, id, parent, title, content, now(), now(), ws, uid); err != nil {
			t.Fatalf("insert %s: %v", id, err)
		}
	}
	mk("root", "Handbuch", nil, "Was hier zu finden ist.")
	mk("c1", "Kapitel eins", "root", filler)
	mk("c2", "Kapitel zwei", "root", filler)
	mk("c3", "Kapitel drei", "root", filler)
	mk("gk", "Abschnitt", "c1", filler)
}

// Too big to concatenate: the root in full, then what is there.
func TestABigSubtreeComesBackAsAManifest(t *testing.T) {
	s := testServer(t)
	uid, _ := signedIn(t, s, "a@example.com")
	ws := soleWorkspace(t, s, uid)
	bigSubtree(t, s, ws, uid)

	out, err := s.mcpSubtree(uid, "root")
	if err != nil {
		t.Fatalf("subtree: %v", err)
	}
	if strings.Contains(out, "Zinsswaps") {
		t.Errorf("the manifest carried the sub-page bodies it exists to replace (%d chars)", len(out))
	}
	// The root comes along whole: it is the index page, and a manifest without
	// it is a list of titles with nothing to choose on.
	if !strings.Contains(out, "Was hier zu finden ist") {
		t.Errorf("the root page's own content was dropped:\n%s", out)
	}
	for _, want := range []string{"Kapitel eins", "Kapitel zwei", "Abschnitt", "id: c1", "id: gk"} {
		if !strings.Contains(out, want) {
			t.Errorf("the manifest is missing %q:\n%s", want, out)
		}
	}
	// Sizes, or there is no basis for picking one.
	if !strings.Contains(out, "k chars") {
		t.Errorf("the manifest gives no sizes:\n%s", out)
	}
}

// A small sub-tree is concatenated exactly as before.
func TestASmallSubtreeIsStillReturnedWhole(t *testing.T) {
	s := testServer(t)
	uid, _ := signedIn(t, s, "a@example.com")
	ws := soleWorkspace(t, s, uid)
	indexedPage(t, s, ws, uid, "root", "Klein", "Die Wurzel.")
	if _, err := s.db.Exec(`INSERT INTO pages (id, parent_id, title, content, position, created_at, updated_at, workspace_id, owner_id, visibility)
		VALUES ('kid', 'root', 'Kind', '[{"type":"paragraph","content":[{"type":"text","text":"Ein Kind."}]}]', 0, ?, ?, ?, ?, 'workspace')`,
		now(), now(), ws, uid); err != nil {
		t.Fatalf("insert: %v", err)
	}
	out, err := s.mcpSubtree(uid, "root")
	if err != nil {
		t.Fatalf("subtree: %v", err)
	}
	if !strings.Contains(out, "Ein Kind") {
		t.Errorf("a small sub-tree was abbreviated:\n%s", out)
	}
	if strings.Contains(out, "sub-page(s)") {
		t.Errorf("a small sub-tree got a manifest it does not need:\n%s", out)
	}
}

// A long page with no children is not a sub-tree, and must not be answered with
// a manifest of nothing.
func TestALongPageWithNoChildrenIsNotManifested(t *testing.T) {
	s := testServer(t)
	uid, _ := signedIn(t, s, "a@example.com")
	ws := soleWorkspace(t, s, uid)
	indexedPage(t, s, ws, uid, "root", "Allein", strings.Repeat("Ein langer Absatz. ", 2000))

	out, err := s.mcpSubtree(uid, "root")
	if err != nil {
		t.Fatalf("subtree: %v", err)
	}
	if strings.Contains(out, "sub-page(s)") {
		t.Errorf("a childless page was given a manifest:\n%s", out)
	}
	if !strings.Contains(out, "Ein langer Absatz") {
		t.Errorf("the body is missing:\n%s", out)
	}
}

// Sub-pages the caller may not read are left out of the manifest as well as out
// of the export — a title is information too.
//
// The reader here is a plain MEMBER on purpose: forbiddenPrivateAncestor lets a
// workspace admin past every private page, so running this as the admin would
// have passed without testing anything.
func TestTheManifestHidesWhatYouMayNotRead(t *testing.T) {
	s := testServer(t)
	uid, _ := signedIn(t, s, "a@example.com")
	ws := soleWorkspace(t, s, uid)
	bigSubtree(t, s, ws, uid)

	other, _ := signedIn(t, s, "other@example.com")
	if _, err := s.db.Exec(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'member')`, ws, other); err != nil {
		t.Fatalf("add member: %v", err)
	}
	if _, err := s.db.Exec(`UPDATE pages SET visibility = 'private' WHERE id = 'c2'`); err != nil {
		t.Fatalf("hide: %v", err)
	}

	out, err := s.mcpSubtree(other, "root")
	if err != nil {
		t.Fatalf("subtree: %v", err)
	}
	if strings.Contains(out, "Kapitel zwei") {
		t.Errorf("a private sub-page is named in the manifest:\n%s", out)
	}
	if !strings.Contains(out, "Kapitel eins") {
		t.Errorf("the readable sub-pages went missing too:\n%s", out)
	}
}

// Size is counted in CHARACTERS, not bytes.
//
// The first version used len(), which is bytes. The threshold then meant
// something different in every language: a page of Vietnamese or German hit the
// limit sooner than an English page of exactly the same length, because its
// characters weigh more in UTF-8. On the instance this was built for the ratio
// is 1.148 bytes per character, so "8000" really bit at about 6965 — and which
// pages got abbreviated depended on their accents.
//
// Two pages of the SAME character count, one ASCII and one not, must be treated
// alike. Both need HEADINGS: without them a long page is returned whole whatever
// the threshold says, and the first version of this test passed for exactly
// that reason — it never reached the code it was meant to be testing.
func TestTheSizeLimitDoesNotDependOnTheLanguage(t *testing.T) {
	s := testServer(t)
	uid, _ := signedIn(t, s, "a@example.com")
	ws := soleWorkspace(t, s, uid)

	const runes = outlineThreshold - 500 // just inside the limit, counted properly
	write := func(id, filler string) {
		content := fmt.Sprintf(`[{"type":"heading","props":{"level":1},"content":[{"type":"text","text":"Head"}]},`+
			`{"type":"paragraph","content":[{"type":"text","text":%q}]}]`, filler)
		if _, err := s.db.Exec(`INSERT INTO pages (id, title, content, position, created_at, updated_at, workspace_id, owner_id, visibility)
			VALUES (?, ?, ?, 0, ?, ?, ?, ?, 'workspace')`, id, id, content, now(), now(), ws, uid); err != nil {
			t.Fatalf("insert %s: %v", id, err)
		}
	}
	ascii := strings.Repeat("a", runes)
	// i18n-ok: not language, just a character that costs two bytes in UTF-8.
	accented := strings.Repeat("ä", runes)
	if len(accented) <= len(ascii) {
		t.Fatalf("the fixture does not test anything: both are %d bytes", len(ascii))
	}
	write("plain", ascii)
	write("accented", accented)

	plainWhole := strings.Contains(readPage(t, s, "plain", false, ""), ascii)
	accentedWhole := strings.Contains(readPage(t, s, "accented", false, ""), accented)
	if !plainWhole {
		t.Fatal("the ascii page was abbreviated although it is inside the limit — the fixture is wrong")
	}
	if !accentedWhole {
		t.Error("same character count, abbreviated anyway: the limit is counting bytes, " +
			"so accented text is cut sooner than ascii of identical length")
	}
}

// Two headings with the same FULL path — the real case (Stockbook, 25/12): a
// page carried "Thông tin Jira › Requirements" twice. The refusal listed the
// two identical paths, so there was no way to pick either one, and asking by
// the full path silently returned the first. Every section now has a number
// in the outline (#3), and a repeated path an ordinal ("… [2]"); both are
// accepted by section, and the refusal names them.
func dupPathPage(t *testing.T, s *Server, ws, uid string) {
	t.Helper()
	content := `[{"type":"heading","props":{"level":1},"content":[{"type":"text","text":"Thông tin Jira"}]},
		{"type":"heading","props":{"level":2},"content":[{"type":"text","text":"Requirements"}]},
		{"type":"paragraph","content":[{"type":"text","text":"erste Anforderungen"}]},
		{"type":"heading","props":{"level":2},"content":[{"type":"text","text":"Breakdown"}]},
		{"type":"paragraph","content":[{"type":"text","text":"erste Aufteilung"}]},
		{"type":"heading","props":{"level":1},"content":[{"type":"text","text":"Thông tin Jira"}]},
		{"type":"heading","props":{"level":2},"content":[{"type":"text","text":"Requirements"}]},
		{"type":"paragraph","content":[{"type":"text","text":"zweite Anforderungen"}]}]`
	if _, err := s.db.Exec(`INSERT INTO pages (id, title, content, position, created_at, updated_at, workspace_id, owner_id, visibility)
		VALUES ('dup', 'Doppelte Pfade', ?, 0, ?, ?, ?, ?, 'workspace')`, content, now(), now(), ws, uid); err != nil {
		t.Fatalf("insert: %v", err)
	}
}

func TestAPathThatOccursTwiceCanStillBeChosen(t *testing.T) {
	s := testServer(t)
	uid, _ := signedIn(t, s, "a@example.com")
	ws := soleWorkspace(t, s, uid)
	dupPathPage(t, s, ws, uid)
	p, _ := s.getPage("dup")

	// The outline numbers every section and marks the repeat.
	out, err := pageReadout(p, true, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"#1", "#2", "#3", "#4", "#5", "[2]"} {
		if !strings.Contains(out, want) {
			t.Errorf("the outline lacks %q:\n%s", want, out)
		}
	}
	// The example in the hint is one that resolves: here the first path occurs
	// twice, so the bare path would be refused.
	if !strings.Contains(out, `e.g. "Thông tin Jira [1]"`) {
		t.Errorf("the hint's example is not one that resolves:\n%s", out)
	}

	read := func(section string) (string, error) { return pageReadout(p, false, section) }

	// The full path, said once, no longer picks the first silently.
	if _, err := read("Thông tin Jira › Requirements"); err == nil {
		t.Error("a full path that occurs twice was resolved silently")
	} else if !strings.Contains(err.Error(), "#2") || !strings.Contains(err.Error(), "#5") ||
		!strings.Contains(err.Error(), "Thông tin Jira › Requirements [2]") {
		t.Errorf("the refusal does not say how to choose: %v", err)
	}
	// The last heading alone: refused the same way, naming numbers and ordinals.
	if _, err := read("Requirements"); err == nil || !strings.Contains(err.Error(), "#5") || !strings.Contains(err.Error(), "[2]") {
		t.Errorf("an ambiguous last heading: %v", err)
	}

	// Each spelling reaches the section it names, and only that one.
	for _, c := range []struct{ section, want, not string }{
		{"#2", "erste Anforderungen", "zweite"},
		{"#5", "zweite Anforderungen", "erste"},
		{"5", "zweite Anforderungen", "erste"},
		{"Thông tin Jira › Requirements [1]", "erste Anforderungen", "zweite"},
		{"Thông tin Jira › Requirements [2]", "zweite Anforderungen", "erste"},
		{"thông tin jira › requirements [2]", "zweite Anforderungen", "erste"},
		{"Requirements [2]", "zweite Anforderungen", "erste"},
		{"Breakdown", "erste Aufteilung", "Anforderungen"},
	} {
		got, err := read(c.section)
		if err != nil {
			t.Errorf("section %q: %v", c.section, err)
			continue
		}
		if !strings.Contains(got, c.want) || strings.Contains(got, c.not) {
			t.Errorf("section %q read the wrong part:\n%s", c.section, got)
		}
	}
	// A number past the end says what the range is.
	if _, err := read("#9"); err == nil || !strings.Contains(err.Error(), "#1") || !strings.Contains(err.Error(), "#5") {
		t.Errorf("an out-of-range number: %v", err)
	}
}

// A heading that is itself a number is read as the heading, not as "#N".
func TestAHeadingNamedLikeANumberIsStillThatHeading(t *testing.T) {
	s := testServer(t)
	uid, _ := signedIn(t, s, "a@example.com")
	ws := soleWorkspace(t, s, uid)
	content := `[{"type":"heading","props":{"level":1},"content":[{"type":"text","text":"Einleitung"}]},
		{"type":"paragraph","content":[{"type":"text","text":"vorne"}]},
		{"type":"heading","props":{"level":1},"content":[{"type":"text","text":"1"}]},
		{"type":"paragraph","content":[{"type":"text","text":"Kapitel eins"}]}]`
	if _, err := s.db.Exec(`INSERT INTO pages (id, title, content, position, created_at, updated_at, workspace_id, owner_id, visibility)
		VALUES ('num', 'Zahlen', ?, 0, ?, ?, ?, ?, 'workspace')`, content, now(), now(), ws, uid); err != nil {
		t.Fatalf("insert: %v", err)
	}
	p, _ := s.getPage("num")
	got, err := pageReadout(p, false, "1")
	if err != nil || !strings.Contains(got, "Kapitel eins") {
		t.Errorf("section \"1\" should be the heading called 1: %v\n%s", err, got)
	}
	got, err = pageReadout(p, false, "#1")
	if err != nil || !strings.Contains(got, "vorne") {
		t.Errorf("section \"#1\" should be the first section: %v\n%s", err, got)
	}
}
