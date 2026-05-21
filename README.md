# Mimo Image Proxy

当使用不支持图片的文本模型（如 mimo-v2.5-pro）时，自动将图片替换为文字描述的代理服务。

## 背景

在使用 Claude Code 接入 mimo 大模型时，发现 mimo-v2.5-pro 是纯文本模型，不支持图片输入。当上下文中包含图片时，API 会返回错误。

## 解决方案

创建一个本地代理服务，在请求到达 mimo API 之前：
1. 检测请求中是否包含图片
2. 调用支持图片的视觉模型（mimo-v2.5）生成图片描述
3. 将图片替换为文字描述
4. 转发修改后的请求到文本模型

## 工作原理

```
Claude Code  ──→  Proxy (localhost:8082)  ──→  mimo-v2.5-pro (文本模型)
                        │
                        └──→  mimo-v2.5 (视觉模型) ──→ 获取图片描述
```

## 快速开始

### 1. 安装依赖

```bash
cd mimo-proxy
npm install  # 目前无额外依赖，使用 Node.js 内置模块
```

### 2. 配置环境变量

复制 `.env.example` 为 `.env` 并填写配置：

```bash
cp .env.example .env
```

编辑 `.env` 文件：

```env
MIMO_API_URL=https://your-mimo-api-endpoint.com
MIMO_API_KEY=your-api-key
MIMO_VISION_MODEL=mimo-v2.5
MIMO_TEXT_MODEL=mimo-v2.5-pro
MIMO_PROXY_PORT=8082
```

### 3. 启动代理

**Windows:**
```bash
start.bat
```

**或直接运行:**
```bash
node server.js
```

### 4. 配置 Claude Code

在 `.claude/settings.local.json` 中添加：

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://localhost:8082"
  }
}
```

## 开发过程中遇到的问题

### 问题 1: 请求体中的多字节字符乱码

**现象**: 包含中文或 Emoji 的请求会导致 JSON 解析失败。

**原因**: 使用字符串拼接 `body += chunk` 收集请求体时，如果多字节字符被截断在两个 chunk 之间，会导致乱码。

**修复**: 使用 Buffer 数组收集，最后统一转换：
```javascript
const chunks = [];
for await (const chunk of clientReq) {
  chunks.push(chunk);
}
let body = Buffer.concat(chunks).toString('utf8');
```

### 问题 2: Content-Length 不匹配

**现象**: 替换图片后，mimo API 返回 socket hang up 错误。

**原因**: 修改请求体后没有更新 Content-Length 头，导致 API 收到的请求体长度不匹配。

**修复**: 修改请求体后重新计算 Content-Length：
```javascript
if (processedBody !== body) {
  const encoder = new TextEncoder();
  const bodyBytes = encoder.encode(processedBody);
  forwardHeaders['content-length'] = bodyBytes.length.toString();
}
```

### 问题 3: 图片检测遗漏（tool_result 嵌套）

**现象**: 某些图片没有被检测到，直接转发给 API 导致 404 错误。

**原因**: 在工具调用（Tool Use）场景中，图片嵌套在 `tool_result` 内部，而不是在顶层 content 数组中：
```json
{
  "type": "tool_result",
  "content": [
    { "type": "image", "source": {...} }  // 图片在这里！
  ]
}
```

**修复**: 递归检查 `tool_result` 内部的内容：
```javascript
function hasImageContent(content) {
  if (!Array.isArray(content)) return false;
  return content.some(block => {
    if (block.type === 'image') return true;
    if (block.type === 'tool_result' && Array.isArray(block.content)) {
      return block.content.some(subBlock => subBlock.type === 'image');
    }
    return false;
  });
}
```

### 问题 4: 压缩响应处理

**现象**: API 返回的错误信息显示为乱码。

**原因**: API 返回的响应是 gzip 压缩的，但代码直接以文本方式读取。

**修复**: 检测 Content-Encoding 并使用对应的解压方式：
```javascript
const encoding = res.headers['content-encoding'];
if (encoding === 'gzip') {
  data = zlib.gunzipSync(buffer).toString('utf8');
}
```

### 问题 5: .env 文件引号处理

**现象**: API 返回 401 认证错误。

**原因**: .env 文件中的值包含引号（如 `MIMO_API_KEY="sk-xxx"`），引号被作为值的一部分。

**修复**: 解析 .env 时去除首尾引号：
```javascript
if ((value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))) {
  value = value.slice(1, -1);
}
```

### 问题 6: URL 路径重复

**现象**: 请求路径变成 `/anthropic/anthropic/v1/messages`。

**原因**: 当 `MIMO_API_URL` 包含路径时，拼接请求路径会导致重复。

**修复**: 检测并防止路径重复：
```javascript
if (apiInfo.basePath && requestPath.startsWith(apiInfo.basePath)) {
  fullPath = requestPath;
} else {
  fullPath = `${apiInfo.basePath}${requestPath}`;
}
```

## 配置说明

| 环境变量 | 说明 | 默认值 |
|---------|------|--------|
| `MIMO_API_URL` | mimo API 端点 | - |
| `MIMO_API_KEY` | API 密钥 | 使用 ANTHROPIC_API_KEY |
| `MIMO_VISION_MODEL` | 视觉模型 ID | mimo-v2.5 |
| `MIMO_TEXT_MODEL` | 文本模型 ID | mimo-v2.5-pro |
| `MIMO_PROXY_PORT` | 代理端口 | 8082 |
| `MIMO_PROXY_TIMEOUT` | 请求超时(ms) | 120000 |
| `MIMO_PROXY_LOG_LEVEL` | 日志级别 | info |

## 日志级别

- `debug`: 显示所有请求详情（推荐调试时使用）
- `info`: 显示重要操作（默认）
- `warn`: 只显示警告
- `error`: 只显示错误

## 特性

- **图片描述缓存**: 相同图片不会重复调用视觉模型
- **LRU 缓存策略**: 最多缓存 100 张图片描述
- **CORS 支持**: 可用于前端项目
- **压缩响应处理**: 自动处理 gzip/deflate/brotli 压缩
- **详细日志**: 方便调试和问题排查

## 许可证

MIT
