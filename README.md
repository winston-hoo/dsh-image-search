# 按需图片搜索（DSH 插件）

一个只在你主动使用时才工作的 DeepSeek 图片搜索入口：在 DSH 输入框输入斜杠命令并附上图片。

> 这是一个第三方社区插件，不是 DeepSeek 官方插件。它调用 DeepSeek API 的图片搜索服务端工具，需要自备可用的 `DEEPSEEK_API_KEY` 凭据。

## 安装

环境要求：DSH 版本满足 `^0.3.0-rc.4`，并且已在 DSH 的模型服务或密钥配置中配置 `DEEPSEEK_API_KEY`。

```bash
git clone https://github.com/winston-hoo/dsh-image-search.git
```

然后在 DSH 的插件管理（或插件安装工具）中，把克隆下来的 `dsh-image-search/` 目录作为本地 bundle 安装，并启用 `dsh-image-search` 条目。插件包名是 `@local/dsh-image-search`。

## 用法

1. 在 DSH 输入框输入 `/image-search`（在命令补全里选中“主动触发一次联网图片搜索”）。
2. 附上 **1 张** 图片。
3. 可在命令后写问题，例如：`/image-search 图中人物是谁？原帖在哪里？`
4. 发送后等待一次独立请求完成，展开结果卡片查看回答和模型引用的来源（不保证每条都支持结论）。

不写问题时，会查证图片的原始出处和图中人物的公开身份。

## 门禁

- 插件**只注册一个人类斜杠命令**；没有注册任何模型工具，也没有监听聊天消息或图片事件。
- 普通聊天、普通发图、其他模型调用都**不会**触发本插件。
- 未执行 `/image-search` 时：不读取图片、不解析 API 密钥、不发任何网络请求、不产生额外模型 token。
- 只有执行 `/image-search` 才会读取**本次命令附图**。一次命令最多发出 1 次 DeepSeek API 请求，失败不自动重试。
- 结果作为命令输出只显示在当前界面，不发送给当前会话模型；DSH 会按命令机制在会话日志中记录命令生命周期与结果文本。

## 行为与费用

- 调用 `https://api.deepseek.com/anthropic/v1/messages`，模型固定为 `deepseek-flash`，启用 `deepseek_web_search` 服务端工具，凭据通过 DSH 凭据服务解析 `DEEPSEEK_API_KEY`。
- 服务端搜索工具本身不按次收费，但这次独立请求消耗的模型 token 会计入你的 DeepSeek API 账户。
- 插件会核对响应中是否真的发生了 `deep_image_search` / `image_search`。如果模型没有调用图片搜索，会明确警告并标为未完成，不把模型猜测当作搜索结果。
- 单张图片上限 32 MiB，支持 JPEG、PNG、WebP、GIF；请求超时 240 秒；输出上限 4096 token。
- 插件不落盘图片、响应或结果，不做缓存，不打印 API 密钥。

## 限制

这不是人脸识别库，也不是“保证找到本人账号”的服务；它只是让模型用你提供的图片做公开网页图片搜索。模型可能认错人，也可能列出未被引用核实的候选链接，请点开来源自行核对。图片会发送给 DeepSeek API；不在搜索范围内的敏感图片不要使用。

## 开发与测试

测试使用 Node.js 内置的 `assert`，通过模拟的 DSH 服务和模拟网络响应运行，不访问真实 API、不读取真实凭据。

```bash
npm test
```

## 脱敏

仓库中不包含任何 API 密钥、个人凭据、本地绝对路径、真实附件或实网查询结果。运行时的凭据由 DSH 凭据服务解析，仅用于当次请求的 `x-api-key` 请求头。

## 许可

MIT

## 文件

- `index.js`：命令注册、严格门禁、单次请求与结果整理
- `cordis.patch.yml`：DSH bundle 插入声明
- `package.json`：bundle 元数据、locale 与图标导出
- `locale/`：插件列表中的中文、英文标题与描述
- `icon.svg`：原创 SVG 图片搜索图标
- `test/plugin.test.mjs`：离线单元测试
