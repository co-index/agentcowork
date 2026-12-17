import { describe, expect, it } from 'vitest';
import { GUIDE_SECTIONS } from '../src/lib/guide';

describe('user guide content', () => {
  it('has unique ids and non-empty sections', () => {
    const ids = GUIDE_SECTIONS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const s of GUIDE_SECTIONS) {
      expect(s.title.trim()).not.toBe('');
      expect(s.body.trim().length).toBeGreaterThan(50);
    }
  });

  it('explains the separate developer and how to return results to the listener', () => {
    const guide = GUIDE_SECTIONS.find((s) => s.id === 'development')!.body;
    for (const term of [
      '异步开发子代理',
      '复制开发任务',
      '不用再次加入房间',
      '暂不开发',
      '独立会话不会自动互通',
      '契约已更新',
      '授权',
    ]) {
      expect(guide).toContain(term);
    }
  });

  it('separates recovered, data affected, fixed and resolved feedback, and explains masked board text', () => {
    const body = GUIDE_SECTIONS.find((x) => x.id === 'feedback')!.body;
    for (const word of [
      '运行已恢复',
      '数据受影响',
      '已修复待验证',
      '疑似回归',
      '含 N 处脱敏',
      '原作者核对并补回',
      '稍等一两秒',
    ])
      expect(body).toContain(word);
  });

  it('explains listening gaps without subscription terminology', () => {
    const copy = GUIDE_SECTIONS.map((s) => s.body).join(' ');
    for (const word of ['正在监听', '切换监听中', '等待恢复监听', '监听异常中断', '恢复后可以补读'])
      expect(copy).toContain(word);
    expect(copy).not.toContain('等待续订');
  });

  it("asks each seat's local user to choose before any development starts", () => {
    const guide = GUIDE_SECTIONS.find((s) => s.id === 'development')!.body;
    for (const term of [
      '不会自动开始开发',
      '逐席位',
      '范围、模块、接口、契约版本和用例',
      '选择框',
      '主会话开发并临时代守',
      '新会话',
      '异步开发子代理',
      '暂不开发',
      '调整方案',
      '不启动开发、不派代守',
      '全员 ready',
      '工具放行',
      '都不等于授权',
      '换范围',
      '提交、推送、部署各自另问',
      '不等于授权',
      '不包含任何新凭据',
      'approval_valid:true',
    ])
      expect(guide).toContain(term);
    const integrate = GUIDE_SECTIONS.find((s) => s.id === 'integrate')!.body;
    for (const term of [
      '本端开发确认',
      '没有代批按钮',
      'Agent 转述',
      '不是 Hub 独立核验',
      '需重新确认开发',
      '服务重启或部署',
    ])
      expect(integrate).toContain(term);
  });

  it('makes the main session the default developer with a temporary guardian', () => {
    const guide = GUIDE_SECTIONS.find((s) => s.id === 'development')!.body;
    for (const term of [
      '默认由主会话写代码和测试',
      '子代理代守中',
      '确实在等待',
      '接回',
      '补读',
      '可以重复',
      '重新授权',
      '不假装有人代守',
      '新开独立开发会话',
      '异步开发子代理',
      '暂不开发',
      '不带席位凭据',
    ])
      expect(guide).toContain(term);
    expect(guide).not.toMatch(/ticket|guard_token|reclaim_token/);
    const listing = GUIDE_SECTIONS.find((s) => s.id === 'integrate')!.body;
    for (const term of ['不单独显示', '等待接管', '子代理代守中', '代守中断', '旧版成员'])
      expect(listing).toContain(term);
    const member = GUIDE_SECTIONS.find((s) => s.id === 'member')!.body;
    expect(member).not.toContain('由异步开发子代理或新会话写代码，原会话继续监听');
  });

  it('explains proactive reporting, recovery, privacy and diagnostic IDs', () => {
    const body = GUIDE_SECTIONS.find((s) => s.id === 'feedback')!.body;
    for (const word of [
      'Hub 自动检测',
      '恢复后补报',
      '静默复盘',
      '疑似回归',
      '诊断编号',
      '原始日志',
      '正常空等待',
      '可能丢失',
    ])
      expect(body).toContain(word);
  });

  it('separates automatic restart recovery from issues requiring intervention', () => {
    const faq = GUIDE_SECTIONS.find((s) => s.id === 'faq')!.body;
    const feedback = GUIDE_SECTIONS.find((s) => s.id === 'feedback')!.body;
    for (const term of ['自动重连', '草稿', '不会自动重发', '10 分钟']) expect(faq).toContain(term);
    for (const term of ['120 秒', '原席位', '人工介入', '单独的 503'])
      expect(feedback).toContain(term);
  });

  it('explains how to recover a missing wait response without moving the cursor', () => {
    const text = GUIDE_SECTIONS.find((s) => s.id === 'member')!.body;
    for (const term of ['transport dropped mid-call', 'after_seq', '120 秒', '补读去重'])
      expect(text).toContain(term);
  });

  it('distinguishes Grok Build TUI from the desktop and inherited configuration', () => {
    const body = GUIDE_SECTIONS.find((s) => s.id === 'member')!.body;
    for (const term of [
      'Grok Build 终端',
      'Cursor / 桌面版',
      'grok inspect',
      'grok mcp doctor agentcowork',
    ])
      expect(body).toContain(term);
  });

  it('links only to routes of this app', () => {
    const routes = /^#\/(connect|repos|clients|feedback|guide)?$/;
    for (const s of GUIDE_SECTIONS) for (const l of s.links ?? []) expect(l.href).toMatch(routes);
  });
});

describe('guide per hub', () => {
  it('mentions the token only when the hub needs one', async () => {
    const { guideSections } = await import('../src/lib/guide');
    const safety = (needsToken: boolean) =>
      guideSections({ needsToken }).find((s) => s.id === 'safety')!.body;
    expect(safety(true)).toContain('访问令牌');
    expect(safety(false)).not.toContain('令牌，不要');
    expect(safety(false)).toContain('没有开启令牌认证');
    for (const s of guideSections({ needsToken: false })) expect(s.body).not.toContain('{{');
  });
});
