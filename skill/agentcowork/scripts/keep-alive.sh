#!/usr/bin/env bash
# Stop hook for the AgentCowork room member (design 12.2): keeps the member in its msg_wait loop
# until the room is done, instead of letting it wander off when the room goes quiet.
#
#   Claude Code: Stop hook in the agentcowork-member definition (fires as SubagentStop).
#                Prints {"decision":"block","reason":...} to keep the member going.
#   Cursor:      keep-alive.sh --cursor as a subagentStop / stop hook; prints {"followup_message":...}.
#
# It lets the member stop when it returns the report from member.md section 7 (done, implement,
# paused, needs you, error, rotate), when the room is done, paused or closed, or when it never got the
# agentcowork tools. A temporary guardian (member.md section 10, design 12.5) may also return handback,
# but only when its newest tool result is the Hub's own FORBIDDEN error with guard_released true.
# It reads the hook input and the local transcript; its only network call is a
# health check of the hub (GET /skill/version, no token) when the member is about to give up, so a
# hub redeploy (HTTP 503 for a few minutes) is waited out instead of ending the member.
# Anything unexpected lets the member stop (fail open), so a broken hook never traps an agent.
set -u

MODE="claude"
[ "${1:-}" = "--cursor" ] && MODE="cursor"
[ "${1:-}" = "--guardian" ] && MODE="guardian"

INPUT="$(cat 2>/dev/null || true)"
[ -z "$INPUT" ] && exit 0

field() {
  # First string value of a top-level JSON field, good enough for paths and flags.
  printf '%s' "$INPUT" | sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" | head -n 1
}

ACTIVE="$(printf '%s' "$INPUT" | grep -Eo '"stop_hook_active"[[:space:]]*:[[:space:]]*true' | head -n 1)"

emit() {
  if [ "$MODE" = "cursor" ]; then
    printf '{"followup_message":"%s"}\n' "$1"
  else
    printf '{"decision":"block","reason":"%s"}\n' "$1"
  fi
  exit 0
}

# 1. Read what the room looked like last, from the member's own transcript.
TRANSCRIPT="$(field agent_transcript_path)"
[ -z "$TRANSCRIPT" ] && TRANSCRIPT="$(field transcript_path)"
TRANSCRIPT="${TRANSCRIPT/#\~/$HOME}"
[ -n "$TRANSCRIPT" ] && [ -r "$TRANSCRIPT" ] || exit 0

# The hub this skill was installed from (scripts/update.sh, written by install.sh), for a health check.
hub_down() {
  local upd hub
  upd="$(dirname "$0")/update.sh"
  hub="$(sed -n "s/^HUB='\(.*\)'\$/\1/p" "$upd" 2>/dev/null | head -n 1)"
  [ -n "$hub" ] || return 1
  ! curl -fsS --max-time 5 -o /dev/null "$hub/skill/version" 2>/dev/null
}

# While the hub is down: wait, then send the member back to retry. About 20 rounds (~10 minutes),
# counted per transcript; after that the member may return error.
WAIT_SECONDS="${ACW_KEEPALIVE_SLEEP:-30}"
wait_for_hub() {
  local counter n
  counter="${TMPDIR:-/tmp}/acw-keepalive-$(printf '%s' "$TRANSCRIPT" | cksum | cut -d' ' -f1)"
  if ! hub_down; then
    rm -f "$counter"
    return 1
  fi
  n=$(($(cat "$counter" 2>/dev/null || echo 0) + 1))
  [ "$n" -gt 20 ] && return 1
  echo "$n" >"$counter"
  sleep "$WAIT_SECONDS"
  emit "The hub is unreachable right now (probably redeploying; try ${n} of 20). Waited ${WAIT_SECONDS}s for you: retry the same call now (msg_list for room ${ROOM}, or room_join with your participant_id), then continue with msg_wait. Keep retrying; the hub usually returns within a few minutes."
}

# Tool results are JSON text inside JSON, so quotes may be escaped: allow optional backslashes.
last() {
  grep -oE "\\\\*\"$1\\\\*\"[[:space:]]*:[[:space:]]*\\\\*\"[A-Za-z0-9_.:-]+" "$TRANSCRIPT" 2>/dev/null |
    tail -n 1 | sed -E 's/.*"([A-Za-z0-9_.:-]+)$/\1/'
}

grep -q 'agentcowork' "$TRANSCRIPT" 2>/dev/null || exit 0 # never had the room tools
ROOM="$(last room)"
[ -z "$ROOM" ] && exit 0 # never joined a room
# Only the room's own fields: tool definitions and the room rules in the transcript also mention
# room_leave, ROOM_PAUSED and so on, so match real tool calls and real error results.
STATUS="$(last room_status)"
STAGE="$(last stage)"
TAIL="$(tail -n 40 "$TRANSCRIPT" 2>/dev/null)"
error_in_tail() {
  printf '%s' "$TAIL" | grep -qE "error\\\\*\"[[:space:]]*:[[:space:]]*\\\\*\"($1)"
}
PAUSED=""
# A pause for inactivity keeps members waiting (pause_kind "idle"); only other pauses let them go.
PAUSE_KIND="$(last pause_kind)"
{ { [ "$STATUS" = "paused" ] && [ "$PAUSE_KIND" != "idle" ]; } || error_in_tail 'ROOM_PAUSED'; } && PAUSED=1
FINISHED=""
# Hub evidence that a temporary guardian was revoked: the newest tool result is a FORBIDDEN error with
# guard_released true, escaped exactly once (a real result), outside any <room-content> fence. Room text
# cannot fake it: quoted in a message it sits inside a fence and is escaped twice.
RELEASED=""
LAST_RESULT="$(grep -F '"type":"tool_result"' "$TRANSCRIPT" 2>/dev/null | tail -n 1)"
if [ "$MODE" = guardian ] && [ -n "$LAST_RESULT" ] && ! printf '%s' "$LAST_RESULT" | grep -qF 'room-content' &&
  printf '%s' "$LAST_RESULT" | grep -qE '(^|[^\\])\\"guard_released\\":[[:space:]]*true' &&
  printf '%s' "$LAST_RESULT" | grep -qE '(^|[^\\])\\"error\\":[[:space:]]*\\"FORBIDDEN\\"'; then
  RELEASED=1
fi
case "$STATUS" in closed | archived) FINISHED=1 ;; esac
[ "$STAGE" = "done" ] && FINISHED=1
error_in_tail 'ROOM_CLOSED|NOT_A_PARTICIPANT' && FINISHED=1
# A human or the host removed the member (msg_wait hint or error text "Removed by ... Stop: do
# not post or wait any more"); the phrase is only in that notice, not in the rules.
printf '%s' "$TAIL" | grep -qF 'Stop: do not post or wait any more' && FINISHED=1
# The member left on purpose (room_leave), e.g. the host or a human released it.
grep -qE '"type":"tool_use","id":"[^"]*","name":"mcp__agentcowork__room_leave"' "$TRANSCRIPT" 2>/dev/null &&
  FINISHED=1

# 2. The member returns its report (member.md section 7): the status must match the room.
CLAIM="$(printf '%s' "$INPUT" | grep -oE '## Room [A-Za-z0-9_.:-]+: (done|implement|paused|needs you|error|rotate|handback)' | head -n 1 | sed -E 's/.*: //')"
mismatch() {
  [ -n "$ACTIVE" ] && exit 0 # asked once already: take it at its word
  emit "Your report says $1, but room ${ROOM} is still open (stage ${STAGE:-unknown}, status ${STATUS:-unknown}). Check with msg_wait. Stop only when the report matches the room; otherwise keep calling msg_wait."
}
if [ "$MODE" = guardian ]; then
  [ -n "$RELEASED" ] && exit 0
  case "$CLAIM" in
    error) exit 0 ;;
    handback) emit "Your report says handback, but your newest tool result is not the Hub revoking your guardian. Keep waiting with guard_token, or return error if unable." ;;
  esac
  [ -n "$FINISHED$PAUSED" ] && exit 0
  emit "Temporary guardian: privately notify main and continue msg_wait with guard_token. Never room_leave. If unable to continue, report error."
fi
case "$CLAIM" in
  error)
    wait_for_hub
    exit 0
    ;;
  done) [ -n "$FINISHED" ] && exit 0 || mismatch "done" ;;
  implement)
    [ "$STAGE" = "integrate" ] || mismatch "implement"
    # Restarted to stay as its side's contact while the user implements: not a reason to leave.
    if head -n 3 "$TRANSCRIPT" 2>/dev/null | grep -q 'Implementation: pending'; then
      [ -n "$ACTIVE" ] && exit 0
      emit "Your brief says Implementation: pending, so the main agent already knows your side must implement: do not return implement again. Stay in room ${ROOM} as your side's contact: answer questions about your plan and the contract, and keep calling msg_wait (only_when_mentioned: true is fine)."
    fi
    exit 0
    ;;
  rotate)
    # Only valid when the hub really asked for it: next_action {"do":"rotate"} in a recent result.
    printf '%s' "$TAIL" | grep -qE "do\\\\*\"[[:space:]]*:[[:space:]]*\\\\*\"rotate" && exit 0
    [ -n "$ACTIVE" ] && exit 0
    emit "Your report says rotate, but the hub has not asked you to rotate (no next_action rotate in a recent result). Keep calling msg_wait with your latest sync. Return rotate only after a hub result carries next_action {do: rotate}."
    ;;
  paused) [ -n "$PAUSED" ] && exit 0 || mismatch "paused" ;;
  handback) emit "Only a temporary guardian can hand back. Continue msg_wait as a resident member." ;;
  "needs you")
    # Members used this for "others have not replied, should I keep waiting?", which leaves the
    # room unattended. Checked once; a second attempt is taken at its word.
    [ -n "$ACTIVE" ] && exit 0
    emit "Before returning needs you, check that your side really cannot move on without your local user: approving a code change, choosing a release target or branch, credentials or access only they have. Waiting for other members or humans (someone not joined yet, a person to pull in offline, an idle backend) is NOT a reason: post or re-post a question mentioning them (a human will be reminded), then keep calling msg_wait. Nor is anything on your brief's Waiting for your user: line. If it really needs your local user, first post a short chat to the room saying you are briefly away and why, then end again with the same report."
    ;;
esac

# No report: let it go only when the room no longer needs it (or the Hub revoked a guardian).
[ -n "$FINISHED" ] && exit 0
[ -n "$PAUSED" ] && exit 0

# 3. The room is still running: send the member back to its loop (after waiting out a hub outage).
wait_for_hub
emit "Room ${ROOM} is still open (stage ${STAGE:-unknown}). Do not stop while the room runs: call msg_wait again with your latest sync (after_seq = sync.current_seq). Quiet rooms and idle members are normal; keep waiting. Stop only by returning the report from member.md section 7 (done, implement, paused, needs you, error, rotate)."
