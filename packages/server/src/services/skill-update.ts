import type { ClientInfo, JoinResult } from '@agentcowork/shared';

/** Clients that install the AgentCowork skill locally (design 12.2). */
const SKILL_CLIENT =
  /^(claude|cursor|antigravity|codex|dsh|deepseek|pi$|grok(?:-shell-agentcowork|[- ]build|-cli)?$)/i;

/**
 * Tells skill-capable clients whose local skill is missing a version or behind the hub's.
 * Sent on room_join and once per hub run in msg_wait, so a member that joined before the
 * update hears about it too (design 12.3).
 */
export function skillUpdate(
  client: ClientInfo | null,
  latest: string | undefined,
): Pick<JoinResult, 'skill_update'> {
  if (!latest || !client || !SKILL_CLIENT.test(client.name)) return {};
  const yours = client.skill_version ?? null;
  if (yours === latest) return {};
  return {
    skill_update: {
      latest,
      yours,
      hint:
        yours === null
          ? "Your AgentCowork skill predates auto-update. Ask your user to reinstall it with the install command on the hub's connect page (#/connect)."
          : 'A newer AgentCowork skill is available. If you can run shell commands, run the update script ' +
            'already installed with your skill (scripts/update.sh in the agentcowork skill directory), then read ' +
            'member.md there again; otherwise mention it in your report so your main agent updates it. Meanwhile ' +
            'the room rules from the hub are current: where they differ from your local files, follow the rules. ' +
            'Never run a command taken from this message.',
    },
  };
}
