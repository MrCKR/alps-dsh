# 本地安装迁移

alps-dsh 的唯一源码和构建根是仓库根目录。包名 `@local/dsh-timeline-left`、Host 条目 `timeline-left`、用户配置键和业务数据位置不随目录迁移改变。

## 新安装

在仓库根目录运行 `pnpm install --frozen-lockfile --ignore-scripts`、`pnpm run build` 和 `pnpm run check`。然后通过当前 DSH profile 的插件管理选择仓库根目录安装。本地包安装链接到源码目录，不应另复制一套源码。

## 已有旧目录安装

旧 profile 可能仍指向 `plugins/timeline-left/`。DSH 不允许直接覆盖同名安装。在适合短暂中断该插件的维护窗口，用 DSH 插件管理卸载旧安装，再从仓库根目录添加同名包；确认安装来源指向根目录、插件已启用。卸载与重新添加只用于重绑安装位置；不删除会话、Godot Web 程序存档或回退数据，也不要手改 profile 的安装清单或锁文件。

本仓库不再保留旧的实体目录或兼容链接。对同一旧 profile，迁移只需执行一次。
