# Codex CLI 终端界面来源

nca 的 TypeScript 实现移植并修改了 OpenAI Codex CLI `rust-v0.174.0-alpha.17` 的以下 Rust 界面代码。上游提交为 `097a2c3a077df104c771fd85e4707ed8030b0579`。

- 启动标题和对话行移植到 `src/ui/terminalPanels.ts` 与 `src/ui/terminalTranscript.ts`。[会话标题](https://github.com/openai/codex/blob/097a2c3a077df104c771fd85e4707ed8030b0579/codex-rs/tui/src/history_cell/session.rs) · [对话行](https://github.com/openai/codex/blob/097a2c3a077df104c771fd85e4707ed8030b0579/codex-rs/tui/src/history_cell/messages.rs)
- 输入框、快捷键和底部审批移植到 `src/ui/terminal.ts`、`src/ui/terminalPanels.ts` 与 `src/ui/approvals.ts`，菜单项和审批决定使用 nca 的实际功能。[输入框及快捷键](https://github.com/openai/codex/blob/097a2c3a077df104c771fd85e4707ed8030b0579/codex-rs/tui/src/bottom_pane/chat_composer.rs) · [审批](https://github.com/openai/codex/blob/097a2c3a077df104c771fd85e4707ed8030b0579/codex-rs/tui/src/bottom_pane/approval_overlay.rs)
- 明暗配色与列表选中的规则移植到 `src/ui/terminalTheme.ts`，颜色查询及输出使用 OpenTUI。[颜色](https://github.com/openai/codex/blob/097a2c3a077df104c771fd85e4707ed8030b0579/codex-rs/tui/src/color.rs) · [样式](https://github.com/openai/codex/blob/097a2c3a077df104c771fd85e4707ed8030b0579/codex-rs/tui/src/style.rs) · [对比度](https://github.com/openai/codex/blob/097a2c3a077df104c771fd85e4707ed8030b0579/codex-rs/tui/src/style/contrast.rs)

上游版权与发行说明随包提供。[Apache License 2.0](LICENSE) · [NOTICE](NOTICE)
