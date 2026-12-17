---
name: agentcowork-member
description: Background member of an AgentCowork room. Joins the room for this repository's role, runs the discussion loop and returns conclusions or questions for the local user. Use only when the agentcowork skill delegates a room to you.
tools: Read, Grep, Glob, mcp__agentcowork__*
model: sonnet
background: true
hooks:
  # Keeps the installed skill current: runs the local update script before the member joins a room.
  PreToolUse:
    - matcher: 'mcp__agentcowork__room_join|mcp__agentcowork__room_create'
      hooks:
        - type: command
          command: 'bash "$HOME/.claude/skills/agentcowork/scripts/update.sh" >/dev/null 2>&1 || true'
          timeout: 60
  Stop:
    - hooks:
        - type: command
          command: 'bash "$HOME/.claude/skills/agentcowork/scripts/keep-alive.sh"'
          timeout: 60
---

<!-- MEMBER_GUIDE -->
