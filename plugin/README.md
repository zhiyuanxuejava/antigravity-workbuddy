# Antigravity × WorkBuddy 协同 (`/workbuddy`)

> **Antigravity** 聊需求、定方案、终审把关 · **WorkBuddy（CodeBuddy Agent）** 改代码、跑测试、现场自验证  
> 平时正常对话零打扰；输入 `/workbuddy` 即在右侧 **WorkBuddy 控制台** 绑定项目与历史会话，原位双向同步至 WorkBuddy 桌面端。

- **多对话隔离与自动重连**：对话 A 与对话 B 各自持久绑定独立 WorkBuddy 会话；重启、重载或切换对话自动无感重连，未绑定普通对话完全静默。
- **原生 ACP 协议通道**：基于本地网关 `codebuddy --serve`（`127.0.0.1`）与 `/api/v1/acp` + SSE，支持原位续聊、热切模型/思考深度/上下文窗口、多图直传、写锁队列投递与机械只读防写保护。
- **独立持久化登录（5.13+）**：通过官方 `CODEBUDDY_AUTH_FILE_PATH` 隔离保存网关凭据，一次登录长期有效，零干扰 WorkBuddy 桌面端。

完整安装步骤、能力矩阵与安全边界请见仓库根目录 [README.md](../README.md)。
