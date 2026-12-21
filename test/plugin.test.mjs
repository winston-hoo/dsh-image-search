import assert from 'node:assert/strict'

const plugin = await import(new URL('../index.js', import.meta.url).href)
assert.deepEqual(plugin.inject, ['commands', 'attachments', 'credentials'])
assert.equal(plugin.name, 'dsh-image-search')

const IMAGE_BYTES = Buffer.from('fake-png-bytes-for-plugin-tests')
const IMAGE_BLOCK = {
  type: 'image',
  attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: IMAGE_BYTES.length, width: 1, height: 1 },
}
const SIGNAL = () => new AbortController().signal
const usage = { server_tool_use: { tool_image_search: 1, web_fetch_requests: 1, web_search_requests: 1 } }
const successPayload = {
  type: 'message',
  model: 'deepseek-flash',
  stop_reason: 'end_turn',
  content: [
    { type: 'thinking', thinking: 'private reasoning' },
    { type: 'server_tool_use', id: 's1', name: 'deepseek_web_search', kind: 'deep_image_search', input: { action: 'search', queries: [] } },
    { type: 'web_search_tool_result', tool_use_id: 's1', kind: 'deep_image_search', content: [{ type: 'web_search_result', title: '候选', url: 'https://example.com/candidate' }] },
    { type: 'server_tool_use', id: 's2', name: 'deepseek_web_search', kind: 'deep_search', input: { action: 'open_page', url: 'https://example.com/a' } },
    { type: 'web_fetch_tool_result', tool_use_id: 's2', kind: 'deep_search', content: {} },
    { type: 'text', text: '### 图片搜索结果\n根据图片搜索结果，这是**测试人物**', citations: [{ type: 'web_search_result_location', url: 'https://example.com/a', title: '示例来源' }] },
    { type: 'text', text: '。\n来源如上。', citations: [{ type: 'web_search_result_location', url: 'https://example.com/a', title: '重复来源' }] },
  ],
  usage,
}

function setup(options = {}) {
  const calls = { register: 0, resolve: 0, readImage: 0, fetch: 0 }
  let definition
  const ctx = {
    effect(factory) {
      const iterator = factory()
      while (!iterator.next().done) {}
    },
    commands: {
      register(def) {
        calls.register += 1
        definition = def
        return () => {}
      },
    },
    credentials: {
      async resolve(ref) {
        calls.resolve += 1
        calls.credentialRef = ref
        if (Object.hasOwn(options, 'credential') && options.credential === undefined) return undefined
        return { value: options.credential ?? 'test-key', source: 'test' }
      },
    },
    attachments: {
      async readImage(ref, signal) {
        calls.readImage += 1
        calls.attachmentRef = ref
        if (options.readError) throw options.readError
        return {
          ref: { attachmentId: 'att-1', mediaType: 'image/png', bytes: IMAGE_BYTES.length, width: 1, height: 1 },
          data: IMAGE_BYTES,
        }
      },
    },
  }
  plugin.apply(ctx)
  assert.equal(calls.register, 1, 'apply must register exactly one command')
  assert.equal(definition.name, 'image-search')
  assert.equal(definition.input.attachments, true)
  assert.equal(typeof definition.handler, 'function')
  return { definition, calls }
}

const originalFetch = globalThis.fetch
const fetchHandlers = []
globalThis.fetch = async (...args) => {
  const handler = fetchHandlers.shift()
  if (!handler) throw new Error('unexpected fetch')
  return handler(...args)
}

try {
  // Prechecks must make zero credential, read, or network calls.
  {
    const { definition, calls } = setup()
    const result = await definition.handler({ rawInput: '', attachments: [], signal: SIGNAL() })
    assert.equal(result.kind, 'error')
    assert.match(result.text, /请把 1 张图片附在命令上/)
    assert.match(result.text, /未读取图片，也未调用 API/)
    assert.deepEqual([calls.resolve, calls.readImage, calls.fetch], [0, 0, 0])
  }
  {
    const { definition, calls } = setup()
    const result = await definition.handler({
      rawInput: '',
      attachments: [{ type: 'file', attachment: { attachmentId: 'file-1', name: 'x.txt', bytes: 1 } }],
      signal: SIGNAL(),
    })
    assert.equal(result.kind, 'error')
    assert.match(result.text, /只接受 1 张图片/)
    assert.deepEqual([calls.resolve, calls.readImage, calls.fetch], [0, 0, 0])
  }
  {
    const { definition, calls } = setup()
    const result = await definition.handler({ rawInput: 'x', attachments: [IMAGE_BLOCK, IMAGE_BLOCK], signal: SIGNAL() })
    assert.equal(result.kind, 'error')
    assert.match(result.text, /一次只处理 1 张图片/)
    assert.deepEqual([calls.resolve, calls.readImage, calls.fetch], [0, 0, 0])
  }
  {
    const { definition, calls } = setup({ credential: undefined })
    const result = await definition.handler({ rawInput: '', attachments: [IMAGE_BLOCK], signal: SIGNAL() })
    assert.equal(result.kind, 'error')
    assert.match(result.text, /未配置 DEEPSEEK_API_KEY/)
    assert.match(result.text, /未读取图片，也未调用 API/)
    assert.deepEqual([calls.resolve, calls.readImage, calls.fetch], [1, 0, 0])
    assert.equal(calls.credentialRef, 'DEEPSEEK_API_KEY')
  }
  {
    const { definition, calls } = setup({ readError: new Error('corrupt image') })
    const result = await definition.handler({ rawInput: '', attachments: [IMAGE_BLOCK], signal: SIGNAL() })
    assert.equal(result.kind, 'error')
    assert.match(result.text, /读取图片失败：corrupt image/)
    assert.deepEqual([calls.resolve, calls.readImage, calls.fetch], [1, 1, 0])
  }
  {
    const { definition, calls } = setup()
    const controller = new AbortController()
    controller.abort()
    const result = await definition.handler({ rawInput: '', attachments: [IMAGE_BLOCK], signal: controller.signal })
    assert.equal(result.kind, 'error')
    assert.match(result.text, /已取消/)
    assert.deepEqual([calls.readImage, calls.fetch], [0, 0])
  }

  // One successful command invocation: one request, one read, exact payload.
  {
    const { definition, calls } = setup()
    let seen
    fetchHandlers.push(async (url, init) => {
      seen = { url, init }
      calls.fetch += 1
      return new Response(JSON.stringify(successPayload), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    const result = await definition.handler({
      rawInput: '  图中人物是谁？  ',
      attachments: [IMAGE_BLOCK],
      signal: SIGNAL(),
    })
    assert.equal(result.kind, 'success', result.text)
    assert.deepEqual([calls.resolve, calls.readImage, calls.fetch], [1, 1, 1])
    assert.equal(seen.url, 'https://api.deepseek.com/anthropic/v1/messages')
    assert.equal(seen.init.method, 'POST')
    assert.equal(seen.init.headers['x-api-key'], 'test-key')
    assert.equal(seen.init.headers['anthropic-version'], '2023-06-01')
    assert.equal(seen.init.signal instanceof AbortSignal, true)
    const body = JSON.parse(seen.init.body)
    assert.equal(body.model, 'deepseek-flash')
    assert.deepEqual(body.tools, [{ type: 'deepseek_web_search', name: 'deepseek_web_search' }])
    assert.deepEqual(body.thinking, { type: 'enabled' })
    assert.equal(body.max_tokens, 4096)
    assert.match(body.messages[0].content[0].text, /图中人物是谁？/)
    assert.match(body.messages[0].content[0].text, /请先实际调用 deepseek_web_search/)
    assert.deepEqual(body.messages[0].content[1], {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: IMAGE_BYTES.toString('base64') },
    })
    assert.match(result.text, /^图片搜索完成 · 1 次请求/)
    assert.match(result.text, /模型：deepseek-flash · 图片搜索 1 次 · 打开网页 1 次/)
    assert.match(result.text, /根据图片搜索结果，这是测试人物。\n来源如上。/)
    assert.match(result.text, /模型引用的来源（不保证每条都支持结论）：\n• 示例来源 — https:\/\/example\.com\/a/)
    assert.doesNotMatch(result.text, /\*\*|###/)
    assert.equal((result.text.match(/示例来源|重复来源/g) || []).length, 1, 'citations must be deduplicated')
    assert.match(result.text, /未发送给当前会话模型/)
    assert.doesNotMatch(result.text, /test-key/)
    assert.doesNotMatch(result.text, /private reasoning/)
  }

  // A model answer without any image-search tool call must be flagged.
  {
    const { definition, calls } = setup()
    fetchHandlers.push(async () => {
      calls.fetch += 1
      return new Response(JSON.stringify({
        type: 'message',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '看起来像某人。' }],
        usage: { server_tool_use: { tool_image_search: 0, web_fetch_requests: 0 } },
      }), { status: 200 })
    })
    const result = await definition.handler({ rawInput: '', attachments: [IMAGE_BLOCK], signal: SIGNAL() })
    assert.equal(result.kind, 'error')
    assert.match(result.text, /图片搜索未执行/)
    assert.match(result.text, /没有调用图片搜索工具/)
    assert.match(result.text, /看起来像某人。/)
    assert.equal(calls.fetch, 1)
    assert.doesNotMatch(result.text, /test-key/)
  }

  // HTTP errors and network errors must not retry or leak the API key.
  {
    const { definition, calls } = setup()
    fetchHandlers.push(async () => {
      calls.fetch += 1
      return new Response(JSON.stringify({ error: { message: 'rate limited for test-key' } }), {
        status: 429,
        headers: { 'x-request-id': 'req-429' },
      })
    })
    const result = await definition.handler({ rawInput: '', attachments: [IMAGE_BLOCK], signal: SIGNAL() })
    assert.equal(result.kind, 'error')
    assert.match(result.text, /HTTP 429.+rate limited/)
    assert.match(result.text, /请求 ID：req-429/)
    assert.doesNotMatch(result.text, /test-key/, 'upstream error details must not echo the API key')
    assert.equal(calls.fetch, 1)
  }
  {
    const { definition, calls } = setup()
    fetchHandlers.push(async () => {
      calls.fetch += 1
      throw new TypeError('network down')
    })
    const result = await definition.handler({ rawInput: '', attachments: [IMAGE_BLOCK], signal: SIGNAL() })
    assert.equal(result.kind, 'error')
    assert.match(result.text, /调用 DeepSeek 图片搜索失败：network down（未自动重试）/)
    assert.equal(calls.fetch, 1)
    assert.equal(fetchHandlers.length, 0, 'plugin must not have issued a retry')
  }
} finally {
  globalThis.fetch = originalFetch
}

console.log('PASS: dsh-image-search gating, payload, parsing, citation dedupe, and no-retry tests')
