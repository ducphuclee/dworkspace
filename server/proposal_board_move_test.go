package server

import (
	"strings"
	"testing"
)

// The exact Stockbook scenario, through the browser this time: a member's
// agent proposes a new body for a task, then a person moves the card on the
// board (the browser's propsPatch), then the proposal is published. The body
// lands and the card stays where it was moved.
func TestATaskBodyProposalSurvivesABoardMove(t *testing.T) {
	f := newRebaseFixture(t, "rebase-board@example.test")
	pid := f.propose(t, "Body proposed before the move")
	if rec := patchPage(t, f.s, f.cookie, f.row, `{"propsPatch":{"status":"done"}}`); rec.Code != 200 {
		t.Fatalf("board move: %d %s", rec.Code, rec.Body)
	}
	code, body := f.publish(t, pid)
	if code != 200 {
		t.Fatalf("publish after a board move answered %d: %s", code, body)
	}
	content, _, props := f.stored(t)
	if !strings.Contains(content, "Body proposed before the move") {
		t.Errorf("the body did not land: %s", content)
	}
	if props["status"] != "done" || props["jira"] != "SB-1" {
		t.Errorf("publishing moved the card back: %v", props)
	}
	var status string
	f.s.db.QueryRow(`SELECT status FROM page_change_proposals WHERE id = ?`, pid).Scan(&status)
	if status != proposalStatusPublished {
		t.Errorf("proposal status after publish: %q", status)
	}
}
