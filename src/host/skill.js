/**
 * Optional built-in `fofa-recon` skill registration when the active DSH Host mounts `ctx.skills`.
 * Fails silently / skips cleanly if the Host does not provide a skills service.
 */

const SKILL_CONTENT = `# FOFA 零 F 点资产测绘工作流

当执行网络空间资产测绘任务时，优先遵守以下省额度、0 F 点的推荐路径：

1. **先摸底，不盲拉**：在执行大批次拉取之前，先调用 \`fofa_status\` 确认配置源、可用接口与额度，或使用 \`fofa_scout(mode="count" | "stats" | "host")\` 查看命中规模和端口/协议分布。
2. **图标指纹扩展**：遇到网站或登录页指纹排查，先用 \`fofa_icon\` 本地计算 \`icon_hash\`，再组合附加条件去查。
3. **小批量交互用 \`fofa_query\`**：单页最多返回 10000 条（硬锁 \`page=1\`，绝不翻页），利用预设（\`web\` / \`infra\` / \`cert\` / \`fingerprint\` / \`minimal\`）控制输出字段体积。
4. **全量或批量落盘用 \`fofa_collect\`**：通过 \`before\` 时间游标安全拉取超过单页的数据，支持 \`jsonl\` / \`csv\` / \`txt\` 断点续拉（\`action="resume"\`）。
5. **二次筛选与格式转换 0 额度**：用户追问“只看 443 端口”“只要 IP 列表”“按 IP 去重”时，优先对已有 \`jobId\` 调用 \`fofa_collect(action="transform")\`，**不花任何额度即可瞬间完成**。
`;

export function mountReconSkill(ctx) {
  let mounted = false;
  const tryRegister = (hostCtx) => {
    if (mounted) return;
    const skills = hostCtx?.get?.('skills');
    if (skills === undefined || typeof skills?.register !== 'function') return;
    try {
      hostCtx.effect(
        () =>
          skills.register({
            name: 'fofa-recon',
            description: 'FOFA zero-F-point asset reconnaissance and local dataset workflow guide',
            whenToUse: 'Use when planning or executing FOFA cyberspace asset discovery, recon, quota-safe queries, or dataset exports.',
            source: 'bundled',
            provider: 'dsh-fofatoto',
            content: SKILL_CONTENT,
          }),
        'dsh-fofatoto: fofa-recon skill',
      );
      mounted = true;
    } catch {
      // Optional enhancement: ignore incompatible Host skill signatures
    }
  };

  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['skills'], (skillCtx) => tryRegister(skillCtx));
    } catch {
      // Ignore if skills is not declared in this Host profile
    }
  }
  tryRegister(ctx);
}
