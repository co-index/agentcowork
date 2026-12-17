---
name: agentcowork-member
description: Background member of an AgentCowork room. Joins the room for this repository's role, runs the discussion loop and returns conclusions or questions for the local user. Use only when the agentcowork skill delegates a room to you.
model: inherit
is_background: true
# Not readonly: Cursor runs readonly subagents in Ask mode, which blocks room_join and msg_post.
# member.md still forbids editing files.
---

<!-- MEMBER_GUIDE -->
