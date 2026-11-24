# 本地安装

1. 在仓库根目录运行 `pnpm install --frozen-lockfile --ignore-scripts`、`pnpm run build` 和 `pnpm run check`。
2. 在当前 DSH Profile 的插件管理中选择仓库根目录。插件管理会将本地包链接到该目录。
3. 在插件管理中确认 `@local/alps-dsh` 及 Host 条目 `alps-dsh` 已启用，再打开「设置 → alps-dsh」查看模块开关。

## 从旧安装身份迁移

0.5.0 之前这个包叫 `@local/dsh-timeline-left`，Host 条目和设置表单 id 是 `timeline-left`。两者在 0.4.0 一并改成 `@local/alps-dsh` 和 `alps-dsh`。DSH 不允许直接覆盖同名安装，旧 Profile 需要重绑一次：在插件管理中卸载旧的 `@local/dsh-timeline-left`，再从仓库根目录添加 `@local/alps-dsh`，确认安装来源指向本仓库后启用。

模块开关按 `src/shared/modules.js` 里声明的配置键保存（例如 `godotWebEnabled`、`uiPrototypeEnabled`），不随包名和条目 id 变化。只有 `godotWeb` 读一个旧键 `aquariumEnabled` 作兼容回退（见 `isModuleEnabled`），其余开关需要在新设置页重新确认一次。会话、Godot Web 存档和回退数据都不在这个包里，卸载与重装不会删除它们。不要手改 Profile 的安装清单或锁文件。
