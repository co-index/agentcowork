import type { ClientMemberView, ClientUsageResult, ClientUsageView } from '@agentcowork/shared';
import { isWebSeat } from '../domain/models.js';
import type { Repository } from './ports.js';

/**
 * Which agent tools and models people join with, across all rooms (design 12.4). Web seats are
 * people at a browser, not agents, and are left out.
 */
export async function clientUsage(repo: Repository): Promise<ClientUsageResult> {
  const rooms = await repo.listRooms(['open', 'paused', 'closed', 'archived']);
  const members: (ClientMemberView & { at: number })[] = [];
  for (const room of rooms) {
    for (const p of await repo.listParticipants(room.id)) {
      if (isWebSeat(p) || !p.client) continue;
      members.push({
        room: room.slug,
        display_name: p.displayName,
        role: p.role,
        tool: p.client.mcp_client?.name ?? p.client.name,
        tool_version: p.client.mcp_client?.version ?? p.client.version ?? null,
        model: p.client.model ?? null,
        skill_version: p.client.skill_version ?? null,
        status: p.status,
        last_seen_at: new Date(p.lastSeenAt).toISOString(),
        at: p.lastSeenAt,
      });
    }
  }
  members.sort((a, b) => b.at - a.at);
  const groups = new Map<string, ClientUsageView & { at: number }>();
  for (const m of members) {
    const key = `${m.tool}\u0000${m.model ?? ''}`;
    const g = groups.get(key);
    if (!g) {
      groups.set(key, {
        tool: m.tool,
        tool_version: m.tool_version,
        model: m.model,
        members: 1,
        rooms: [m.room],
        last_seen_at: m.last_seen_at,
        at: m.at,
      });
      continue;
    }
    g.members++;
    if (!g.rooms.includes(m.room)) g.rooms.push(m.room);
  }
  return {
    groups: [...groups.values()].map(({ at: _at, ...g }) => g),
    members: members.slice(0, 500).map(({ at: _at, ...m }) => m),
  };
}
