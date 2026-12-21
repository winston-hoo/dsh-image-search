/**
 * DSH host plugin: explicit, single-shot DeepSeek image search.
 *
 * The plugin registers exactly one human slash command. It installs no model
 * tools and no event listeners, so ordinary messages and images never reach
 * this code. Only a human invocation of `/image-search` with one attached
 * image can read that image, resolve the API key, and make one API request.
 *
 * @module @local/dsh-image-search
 */

export const name = 'dsh-image-search'
export const inject = ['commands', 'attachments', 'credentials']

const ENDPOINT = 'https://api.deepseek.com/anthropic/v1/messages'
const MODEL = 'deepseek-flash'
const CREDENTIAL_REF = 'DEEPSEEK_API_KEY'
const REQUEST_TIMEOUT_MS = 240_000
const MAX_IMAGE_BYTES = 32 * 1024 * 1024
const MAX_OUTPUT_TOKENS = 4096
const MAX_CITED_SOURCES = 8
const ALLOWED_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

const DEFAULT_QUESTION = '请用图片搜索查证这张图片的原始出处和图中人物的公开身份（如有），给出相关账号或页面链接。'
const SEARCH_INSTRUCTION = '请先实际调用 deepseek_web_search，对随附的图片做一次图片搜索，再根据搜索结果回答。如果首轮结果不明确，可以继续搜索或打开候选网页核对。只报告有搜索结果支持的信息；无法确认时要明确说明，不要猜测。请区分已被引用的来源和只是候选的链接。回答使用纯文本，不要使用 Markdown 标题、加粗或代码标记。'

/** Render an unknown thrown value without letting its coercion throw again. */
function messageOf(value) {
  if (value instanceof Error) return value.message || value.name
  try {
    return String(value)
  } catch {
    return '未知错误'
  }
}

/** Keep error details readable and bounded. */
function oneLine(value, maxLength = 360) {
  let text
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value)
  } catch {
    text = messageOf(value)
  }
  if (typeof text !== 'string') text = messageOf(value)
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length > maxLength ? compact.slice(0, maxLength - 1) + '…' : compact
}

/** Never let an upstream error message or transport error echo the API key. */
function redact(value, secret) {
  if (typeof value !== 'string' || typeof secret !== 'string' || secret.length < 4) return value
  return value.split(secret).join('[REDACTED]')
}

function failure(text) {
  return { kind: 'error', text }
}

function buildPrompt(rawInput) {
  const question = typeof rawInput === 'string' ? rawInput.trim() : ''
  return question.length > 0
    ? `${SEARCH_INSTRUCTION}\n\n我的问题：${question}`
    : `${SEARCH_INSTRUCTION}\n\n${DEFAULT_QUESTION}`
}

/** Build one request-scoped abort signal, linked to the command's signal. */
function createRequestSignal(parentSignal) {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error('DeepSeek image search timed out'))
  }, REQUEST_TIMEOUT_MS)
  const forwardAbort = () => controller.abort(parentSignal.reason)
  if (parentSignal.aborted) {
    controller.abort(parentSignal.reason)
  } else {
    parentSignal.addEventListener('abort', forwardAbort, { once: true })
  }
  return {
    signal: controller.signal,
    didTimeOut: () => timedOut,
    dispose() {
      clearTimeout(timer)
      parentSignal.removeEventListener('abort', forwardAbort)
    },
  }
}

function extractDetail(parsed, rawText) {
  const error = parsed && typeof parsed === 'object' ? parsed.error : undefined
  if (typeof error === 'string') return error
  if (error && typeof error === 'object' && typeof error.message === 'string') return error.message
  if (parsed && typeof parsed === 'object' && typeof parsed.message === 'string') return parsed.message
  return rawText
}

/** Command output is rendered as plain text, so remove common Markdown markers. */
function toPlainText(text) {
  return text
    .replace(/^```[^\n]*\n?/gm, '')
    .replace(/^#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*[*+-][ \t]+/gm, '• ')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1 — $2')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*/g, '')
}

/**
 * Execute one explicit invocation. Every path before fetch makes zero network
 * requests; after fetch starts there is no retry and no second request.
 */
async function executeSearch(ctx, invocation) {
  const attachments = Array.isArray(invocation.attachments) ? invocation.attachments : []
  const images = []
  let fileAttachments = 0
  let otherAttachments = 0
  for (const block of attachments) {
    if (block && block.type === 'image') images.push(block)
    else if (block && block.type === 'file') fileAttachments += 1
    else otherAttachments += 1
  }

  const noCall = '（本次未读取图片，也未调用 API）'
  if (fileAttachments > 0 || otherAttachments > 0) {
    return failure(`本命令只接受 1 张图片，不接受文件或其他附件；请移除后再试${noCall}。`)
  }
  if (images.length === 0) {
    return failure(`请把 1 张图片附在命令上再发送。用法：/image-search 想问什么（可省略）${noCall}。`)
  }
  if (images.length > 1) {
    return failure(`一次只处理 1 张图片；请只保留 1 张再试${noCall}。`)
  }

  const attachment = images[0].attachment
  if (!attachment || typeof attachment !== 'object' || typeof attachment.attachmentId !== 'string') {
    return failure(`命令没有收到可读取的图片引用，请重新附加图片后再试${noCall}。`)
  }

  let credential
  try {
    credential = await ctx.credentials.resolve(CREDENTIAL_REF)
  } catch (error) {
    return failure(`读取 DeepSeek 凭据失败：${oneLine(messageOf(error))}${noCall}。`)
  }
  if (!credential || typeof credential.value !== 'string' || credential.value.length === 0) {
    return failure(`未配置 ${CREDENTIAL_REF}，无法调用 DeepSeek 图片搜索。请在 DSH 的模型服务或密钥配置中配置后重试${noCall}。`)
  }
  if (invocation.signal.aborted) return failure('图片搜索已取消，未调用 API。')

  let stored
  try {
    stored = await ctx.attachments.readImage(attachment, invocation.signal)
  } catch (error) {
    if (invocation.signal.aborted) return failure('图片搜索已取消，未调用 API。')
    return failure(`读取图片失败：${oneLine(messageOf(error))}（本次未调用 API）。`)
  }

  const mediaType = stored && stored.ref && typeof stored.ref.mediaType === 'string'
    ? stored.ref.mediaType
    : attachment.mediaType
  if (typeof mediaType !== 'string' || !ALLOWED_MEDIA_TYPES.has(mediaType)) {
    return failure(`不支持的图片格式（${String(mediaType)}）；仅支持 JPEG、PNG、WebP、GIF（本次未调用 API）。`)
  }
  const data = stored && stored.data
  const byteLength = data && typeof data.byteLength === 'number' ? data.byteLength : 0
  if (byteLength === 0) {
    return failure('读取到的图片为空，未调用 API。')
  }
  if (byteLength > MAX_IMAGE_BYTES) {
    return failure(`图片大小为 ${(byteLength / 1024 / 1024).toFixed(1)} MiB，超过 32 MiB 上限，未调用 API。`)
  }
  if (invocation.signal.aborted) return failure('图片搜索已取消，未调用 API。')

  const requestBody = {
    model: MODEL,
    max_tokens: MAX_OUTPUT_TOKENS,
    thinking: { type: 'enabled' },
    tools: [
      { type: 'deepseek_web_search', name: 'deepseek_web_search' },
    ],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: buildPrompt(invocation.rawInput) },
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: mediaType,
              data: Buffer.from(data).toString('base64'),
            },
          },
        ],
      },
    ],
  }

  const startedAt = Date.now()
  const requestSignal = createRequestSignal(invocation.signal)
  let response
  let rawText
  try {
    response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': credential.value,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(requestBody),
      signal: requestSignal.signal,
    })
    rawText = await response.text()
  } catch (error) {
    if (invocation.signal.aborted) return failure('图片搜索已取消。')
    if (requestSignal.didTimeOut()) {
      return failure(`图片搜索超时（${REQUEST_TIMEOUT_MS / 1000} 秒），本次未得到结果。`)
    }
    return failure(`调用 DeepSeek 图片搜索失败：${oneLine(redact(messageOf(error), credential.value))}（未自动重试）。`)
  } finally {
    requestSignal.dispose()
  }

  let parsed
  try {
    parsed = JSON.parse(rawText)
  } catch {
    if (!response.ok) {
      return failure(`DeepSeek API 返回 HTTP ${response.status}（响应不是 JSON）：${oneLine(rawText)}`)
    }
    return failure('DeepSeek API 返回了无法解析的响应（未自动重试）。')
  }

  if (!response.ok) {
    const requestId = response.headers.get('x-request-id') || response.headers.get('request-id')
    const suffix = requestId ? `（请求 ID：${oneLine(requestId, 120)}）` : ''
    return failure(`DeepSeek API 返回 HTTP ${response.status}：${oneLine(redact(extractDetail(parsed, rawText), credential.value))}${suffix}`)
  }
  if (!parsed || typeof parsed !== 'object' || parsed.type === 'error' || parsed.error) {
    return failure(`DeepSeek API 返回错误：${oneLine(redact(extractDetail(parsed, rawText), credential.value))}`)
  }

  const blocks = Array.isArray(parsed.content) ? parsed.content : []
  const answer = toPlainText(blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
    .trim())

  const imageSearchBlocks = blocks.filter((block) => (
    block
    && block.type === 'server_tool_use'
    && block.name === 'deepseek_web_search'
    && typeof block.kind === 'string'
    && block.kind.includes('image_search')
  )).length
  const serverUsage = parsed.usage && parsed.usage.server_tool_use
  const reportedImageSearches = serverUsage && Number.isFinite(serverUsage.tool_image_search)
    ? serverUsage.tool_image_search
    : 0
  const imageSearchCount = Math.max(imageSearchBlocks, reportedImageSearches)
  const reportedFetches = serverUsage && Number.isFinite(serverUsage.web_fetch_requests)
    ? serverUsage.web_fetch_requests
    : 0
  const webFetchCount = Math.max(
    blocks.filter((block) => block && block.type === 'web_fetch_tool_result').length,
    reportedFetches,
  )

  if (answer.length === 0) {
    if (imageSearchCount > 0) {
      return failure(`已执行图片搜索（${imageSearchCount} 次），但模型没有返回可读的文字答案。`)
    }
    return failure('模型没有调用图片搜索，也没有返回可读的文字答案（未自动重试）。')
  }

  const elapsedSeconds = ((Date.now() - startedAt) / 1000).toFixed(1)
  const lines = []
  if (imageSearchCount === 0) {
    lines.push(`图片搜索未执行 · 仅模型判断 · ${elapsedSeconds} 秒`)
    lines.push('警告：模型本次没有调用图片搜索工具。下面只是模型对图片的判断，未经联网查证。')
  } else {
    lines.push(`图片搜索完成 · 1 次请求 · ${elapsedSeconds} 秒`)
    lines.push(`模型：${MODEL} · 图片搜索 ${imageSearchCount} 次 · 打开网页 ${webFetchCount} 次`)
  }
  if (parsed.stop_reason === 'max_tokens') {
    lines.push('提示：回答达到输出长度上限，末尾可能被截断。')
  }
  lines.push('', answer)

  const seen = new Set()
  const cited = []
  for (const block of blocks) {
    if (!block || block.type !== 'text' || !Array.isArray(block.citations)) continue
    for (const citation of block.citations) {
      if (!citation || typeof citation.url !== 'string') continue
      if (!/^https?:\/\//i.test(citation.url) || seen.has(citation.url)) continue
      seen.add(citation.url)
      cited.push({
        url: citation.url,
        title: typeof citation.title === 'string' ? citation.title.trim() : '',
      })
    }
  }
  if (cited.length > 0) {
    lines.push('', '模型引用的来源（不保证每条都支持结论）：')
    for (const source of cited.slice(0, MAX_CITED_SOURCES)) {
      lines.push(source.title ? `• ${source.title} — ${source.url}` : `• ${source.url}`)
    }
    if (cited.length > MAX_CITED_SOURCES) {
      lines.push(`（另有 ${cited.length - MAX_CITED_SOURCES} 个引用来源未在此列出）`)
    }
  }
  lines.push('', '本次为 1 次独立的 DeepSeek API 请求，未自动重试；结果仅显示在此界面，未发送给当前会话模型。')

  if (imageSearchCount === 0) {
    return { kind: 'error', text: lines.join('\n') }
  }
  return { kind: 'success', text: lines.join('\n') }
}

/**
 * Register the only entry point: the human slash command `/image-search`.
 * There is deliberately no `ctx.on(...)`, no model tool, and no message hook.
 */
export function apply(ctx) {
  const active = new Set()
  const handler = (invocation) => {
    const operation = executeSearch(ctx, invocation).catch((error) => {
      if (invocation.signal && invocation.signal.aborted) return failure('图片搜索已取消。')
      return failure(`图片搜索失败：${oneLine(messageOf(error))}`)
    })
    active.add(operation)
    const retire = () => { active.delete(operation) }
    operation.then(retire, retire)
    return operation
  }

  ctx.effect(function* () {
    // Let an in-flight command settle before unregistering during teardown.
    yield async () => { await Promise.allSettled(active) }
    yield ctx.commands.register({
      definitionId: '@local/dsh-image-search',
      name: 'image-search',
      description: '主动触发一次联网图片搜索（需附 1 张图；仅显示结果，不进入模型上下文）',
      input: {
        hint: '想问什么？留空则查人物身份和出处；发送前需附 1 张图片',
        attachments: true,
      },
      handler,
    })
  }, 'dsh-image-search lifecycle')
}
