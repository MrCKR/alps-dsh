import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { request } from 'node:http'
import test from 'node:test'
import { listenImages } from './server.ts'

const key = randomBytes(32).toString('base64url')
const authorization = `Bearer ${key}`
const model = 'gemini-web-image'
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
const jsonHeaders = {authorization, 'content-type': 'application/json; charset=utf-8'}
const generations = '/v1/images/generations'
const edits = '/v1/images/edits'

async function start(t, run = async () => png, models = () => [model]) {
  const server = await listenImages({port: 0, key, models, run})
  t.after(() => server.close())
  const origin = `http://127.0.0.1:${server.port}`
  const post = (fields, headers = {}, signal) => fetch(origin + generations, {
    method: 'POST', headers: {...jsonHeaders, ...headers}, body: JSON.stringify({prompt: 'local generate', ...fields}), signal,
  })
  const edit = form => fetch(origin + edits, {method: 'POST', headers: {authorization}, body: form})
  return {...server, origin, post, edit}
}

async function expectFailure(response, status, code) {
  assert.equal(response.status, status)
  assert.equal(response.headers.has('access-control-allow-origin'), false)
  const {error} = await response.json()
  assert.equal(error.code, code)
  assert.ok(error.message)
  assert.ok(!JSON.stringify(error).includes(key))
  return error.message
}

test('validates listener config, authenticates model discovery and releases the port', async t => {
  await assert.rejects(listenImages({port: 0, key: 'short'}), {code: 'INVALID'})
  await assert.rejects(listenImages({port: '0', key}), {code: 'INVALID'})
  const {origin, port, close} = await start(t)
  const list = headers => fetch(origin + '/v1/models', {headers})
  await expectFailure(await list({}), 401, 'AUTH')
  await expectFailure(await list({authorization: `Bearer ${'z'.repeat(key.length)}`}), 401, 'AUTH')
  await expectFailure(await list({authorization, origin: 'null'}), 403, 'FORBIDDEN')
  await expectFailure(await list({authorization, origin: 'https://example.invalid'}), 403, 'FORBIDDEN')
  const ok = await list({authorization})
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get('cache-control'), 'no-store')
  assert.equal(ok.headers.has('access-control-allow-origin'), false)
  const payload = await ok.json()
  assert.equal(payload.object, 'list')
  assert.deepEqual(payload.data.map(row => row.id), [model])
  await assert.rejects(listenImages({port, key}), {code: 'EADDRINUSE'})
  await Promise.all([close(), close()])
  const restarted = await listenImages({port, key})
  await restarted.close()
})

test('checks Host, distinct credentials and lengths before accepting a request body', {timeout: 5000}, async t => {
  const {origin} = await start(t)
  for (const [headers, status] of [
    [{authorization: 'bad'}, 401], [{host: 'localhost'}, 403], [{authorization: [authorization, authorization]}, 401],
    [{'content-length': '300000'}, 413], [{'idempotency-key': ['a', 'a']}, 400],
  ]) {
    const req = request(origin + generations, {method: 'POST', headers: {...jsonHeaders, expect: '100-continue', ...headers}})
    let continued = false
    req.on('continue', () => { continued = true })
    req.flushHeaders()
    const [res] = await once(req, 'response')
    res.resume()
    assert.equal(res.statusCode, status)
    assert.equal(continued, false)
    req.destroy()
  }
})

test('dsh-image-gen generation payloads, defaults, ratios and base64 response', async t => {
  const calls = []
  const {post} = await start(t, async input => { calls.push(input); return new Uint8Array(png) })
  for (const [args, ratio] of [
    [{}, 'auto'], [{size: 'auto'}, 'auto'], [{size: '1024x1024'}, '1:1'], [{size: '1536x1024'}, '4:3'],
    [{size: '1024x1536'}, '3:4'], [{size: '1792x1024'}, '16:9'], [{aspect_ratio: '9:16'}, '9:16'],
    [{ratio: '3:4'}, '3:4'], [{size: '21:9'}, '16:9'],
    [{model, n: 1, stream: false, quality: 'standard', response_format: 'b64_json', output_format: 'png', background: 'opaque'}, 'auto'],
  ]) {
    const result = await post(args, {'Idempotency-Key': 'test:123'})
    assert.equal(result.status, 200)
    assert.equal(result.headers.get('x-gemini-web-ratio'), ratio)
    assert.deepEqual((await result.json()).data, [{b64_json: png.toString('base64')}])
    const input = calls.at(-1)
    assert.deepEqual(input, {model, prompt: 'local generate', ratio, images: [], signal: input.signal, idempotencyKey: 'test:123'})
    assert.ok(input.signal instanceof AbortSignal && !input.signal.aborted)
  }
})

function referenceForm() {
  const form = new FormData()
  form.append('model', model)
  form.append('prompt', 'local edit')
  form.append('size', '1024x1024')
  form.append('quality', 'standard')
  return form
}

test('dsh-image-gen multipart uploads preserve reference bytes, type and order', async t => {
  const calls = []
  const {edit} = await start(t, async input => { calls.push(input); return png })
  // The runner handles decoding. Only the file signatures matter at this boundary.
  const refs = [[png, 'image/png'], [Buffer.from('ffd8ffdb', 'hex'), 'image/jpeg'], [Buffer.from('RIFF1234WEBP'), 'image/webp'], [png, 'image/png']]
  for (const count of [1, 4]) {
    const form = referenceForm()
    for (const [bytes, type] of refs.slice(0, count)) form.append(count === 1 ? 'image' : 'image[]', new Blob([bytes], {type}), 'reference')
    if (count > 1) form.append('response_format', 'b64_json')
    const res = await edit(form)
    assert.equal(res.status, 200)
    assert.equal((await res.json()).data[0].b64_json, png.toString('base64'))
    const {prompt, ratio, images} = calls.at(-1)
    assert.equal(prompt, 'local edit')
    assert.equal(ratio, '1:1')
    assert.deepEqual(images, refs.slice(0, count).map(([data, mediaType]) => ({data, mediaType})))
  }
})

test('declines unsupported settings, invalid types, arbitrary image sources and duplicate form fields before run', async t => {
  let runs = 0
  const {post, edit, origin} = await start(t, async () => { runs++; return png })
  for (const fields of [
    {model: 'unknown'}, {prompt: ' '}, {prompt: 'x'.repeat(32001)}, {size: '0x0'}, {size: '16:9', ratio: '1:1'},
    {n: 2}, {n: [1]}, {stream: true}, {background: 'transparent'}, {output_format: 'gif'}, {frame_count: 3},
    {response_format: 'url'}, {url: 'https://example.invalid/'}, {image: 'file:///local'}, {mask: 'x'}, {partial_images: 1},
  ]) await expectFailure(await post(fields), 400, 'INVALID')
  for (const [path, content, status] of [[generations, '{', 400], [generations, '[]', 400], [edits, '{}', 415]]) {
    await expectFailure(await fetch(origin + path, {method: 'POST', headers: jsonHeaders, body: content}), status, 'INVALID')
  }
  for (const kind of ['url', 'missing', 'mismatch', 'many', 'duplicate', 'gif', 'mask', 'extra']) {
    const form = referenceForm()
    const file = new Blob([png], {type: 'image/png'})
    if (kind === 'url') form.append('image', 'https://example.invalid/image.png')
    else if (kind === 'mismatch') form.append('image', new Blob([png], {type: 'image/jpeg'}))
    else if (kind !== 'missing') form.append('image', file)
    if (kind === 'many') for (let i = 0; i < 4; i++) form.append('image[]', file)
    if (kind === 'duplicate') form.append('prompt', 'duplicate')
    if (kind === 'gif') form.append('output_format', 'gif')
    if (kind === 'mask') form.append('mask', file)
    if (kind === 'extra') for (let i = 0; i < 30; i++) form.append('field', String(i))
    await expectFailure(await edit(form), 400, 'INVALID')
  }
  const chunks = new ReadableStream({start(controller) { controller.enqueue(new Uint8Array(270000)); controller.close() }})
  await expectFailure(await fetch(origin + generations, {method: 'POST', headers: jsonHeaders, duplex: 'half', body: chunks}), 413, 'INVALID')
  const form = referenceForm()
  form.append('image', new Blob([png, new Uint8Array(10 * 1024 * 1024)], {type: 'image/png'}))
  await expectFailure(await edit(form), 413, 'INVALID')
  assert.equal(runs, 0)
})

test('reports only safe runner error codes', async t => {
  const {post} = await start(t, async ({prompt}) => { throw Object.assign(new Error(key), {code: prompt, detail: key}) })
  for (const [code, status] of Object.entries({
    TIMEOUT: 504, NO_IMAGE: 502, DOWNLOAD: 502, UPLOAD: 502, UNSUPPORTED: 400, DRAFT: 409, PROTOCOL: 502,
    AUTH: 503, STALE: 503, INVALID: 400, UNAVAILABLE: 503, BUSY: 429, OFFLINE: 503, RATE_LIMIT: 429, ABORTED: 503,
  })) {
    await expectFailure(await post({prompt: code}), status, code)
  }
  await expectFailure(await post({prompt: key}), 502, 'FAILED')
  await expectFailure(await post({prompt: 'constructor'}), 502, 'FAILED')
})

test('limits in-flight work and aborts runners on disconnect and shutdown', {timeout: 5000}, async t => {
  const started = [Promise.withResolvers(), Promise.withResolvers()]
  let count = 0
  const {post, close} = await start(t, async ({signal}) => {
    started[count++].resolve(signal)
    await once(signal, 'abort')
    signal.throwIfAborted()
  })
  const cancel = new AbortController()
  const first = assert.rejects(post({}, {}, cancel.signal), {name: 'AbortError'})
  const a = await started[0].promise
  const second = assert.rejects(post({}), /fetch failed/)
  const b = await started[1].promise
  await expectFailure(await post({}), 429, 'BUSY')
  const disconnected = once(a, 'abort')
  cancel.abort()
  await disconnected
  assert.equal(b.aborted, false)
  await close()
  assert.equal(b.aborted, true)
  await Promise.all([first, second])
})

test('stalled uploads time out after authentication without reaching the runner', {timeout: 5000}, async t => {
  let calls = 0
  const {origin} = await start(t, async () => { calls++; return png })
  t.mock.timers.enable({apis: ['setTimeout']})
  const req = request(origin + generations, {method: 'POST', headers: {...jsonHeaders, expect: '100-continue'}})
  t.after(() => req.destroy())
  const pending = once(req, 'response')
  req.flushHeaders()
  await once(req, 'continue')
  t.mock.timers.tick(30000)
  const [res] = await pending
  assert.equal(res.statusCode, 504)
  res.resume()
  assert.equal(calls, 0)
})

test('deadline returns a safe error and cancels the runner', {timeout: 5000}, async t => {
  const started = Promise.withResolvers()
  const {post} = await start(t, async ({signal}) => {
    started.resolve(signal)
    await once(signal, 'abort')
    signal.throwIfAborted()
  })
  t.mock.timers.enable({apis: ['setTimeout']})
  const pending = post({})
  const signal = await started.promise
  t.mock.timers.tick(1200000)
  assert.equal(signal.aborted, false)
  t.mock.timers.tick(30000)
  assert.equal(signal.aborted, true)
  await expectFailure(await pending, 504, 'TIMEOUT')
})

test('POST /v1/videos/generations supports JSON, multipart reference upload and web parameter validation', async t => {
  const mp4 = Buffer.from('00000018667479706d703432', 'hex')
  const videoCalls = []
  const srv = await listenImages({
    port: 0,
    key,
    models: () => [model, 'gemini-web-video'],
    run: async () => png,
    runVideo: async input => { videoCalls.push(input); return mp4 },
  })
  t.after(() => srv.close())
  const origin = `http://127.0.0.1:${srv.port}`

  const jsonRes = await fetch(origin + '/v1/videos/generations', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ prompt: 'sunrise crane', duration: '15s', aspect_ratio: '9:16', format: 'gif' }),
  })
  assert.equal(jsonRes.status, 200)
  assert.equal(jsonRes.headers.get('x-gemini-web-duration'), '15s')
  assert.equal(jsonRes.headers.get('x-gemini-web-ratio'), '9:16')
  assert.equal(jsonRes.headers.get('x-gemini-web-format'), 'gif')
  const jsonData = await jsonRes.json()
  assert.equal(jsonData.data[0].b64_json, mp4.toString('base64'))
  assert.equal(jsonData.data[0].format, 'gif')
  assert.equal(videoCalls.at(-1).duration, '15s')
  assert.equal(videoCalls.at(-1).ratio, '9:16')
  assert.equal(videoCalls.at(-1).format, 'gif')
  assert.deepEqual(videoCalls.at(-1).images, [])

  const form = new FormData()
  form.append('prompt', 'animate water pavilion')
  form.append('duration', '10s')
  form.append('aspect_ratio', '16:9')
  form.append('image', new Blob([png], { type: 'image/png' }), 'first-frame.png')
  const multiRes = await fetch(origin + '/v1/videos/generations', {
    method: 'POST',
    headers: { authorization },
    body: form,
  })
  assert.equal(multiRes.status, 200)
  assert.equal(videoCalls.at(-1).images.length, 1)
  assert.equal(videoCalls.at(-1).images[0].mediaType, 'image/png')

  for (const bad of [
    { prompt: 'x', duration: '5s' },
    { prompt: 'x', aspect_ratio: '1:1' },
    { prompt: 'x', format: 'webp' },
    { prompt: 'x', model: 'gemini-web-image' },
    { prompt: 'x', unknown_flag: true },
  ]) {
    const r = await fetch(origin + '/v1/videos/generations', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(bad),
    })
    await expectFailure(r, 400, 'INVALID')
  }
})

test('POST /v1/music/generations and /v1/audio/generations support JSON, multipart reference upload and web parameter validation', async t => {
  const mp3 = Buffer.concat([Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00', 'binary'), Buffer.from('audio-payload')])
  const wav = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'binary')
  const musicCalls = []
  const srv = await listenImages({
    port: 0,
    key,
    models: () => [model, 'gemini-web-video', 'gemini-web-music'],
    run: async () => png,
    runMusic: async input => {
      musicCalls.push(input)
      return input.images.length ? wav : mp3
    },
  })
  t.after(() => srv.close())
  const origin = `http://127.0.0.1:${srv.port}`

  const jsonRes = await fetch(origin + '/v1/music/generations', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ prompt: 'autumn bamboo flute', duration: 'standard', vocals: 'instrumental', genre: '电影配乐', format: 'audio' }),
  })
  assert.equal(jsonRes.status, 200)
  assert.equal(jsonRes.headers.get('x-gemini-web-duration'), 'standard')
  assert.equal(jsonRes.headers.get('x-gemini-web-vocals'), 'instrumental')
  assert.equal(jsonRes.headers.get('x-gemini-web-genre'), 'cinematic')
  assert.equal(jsonRes.headers.get('x-gemini-web-format'), 'mp3')
  const jsonData = await jsonRes.json()
  assert.equal(jsonData.data[0].b64_json, mp3.toString('base64'))
  assert.equal(jsonData.data[0].format, 'mp3')
  assert.equal(jsonData.data[0].genre, 'cinematic')
  assert.equal(musicCalls.at(-1).duration, 'standard')
  assert.equal(musicCalls.at(-1).vocals, 'instrumental')
  assert.equal(musicCalls.at(-1).genre, 'cinematic')
  assert.equal(musicCalls.at(-1).format, 'audio')
  assert.deepEqual(musicCalls.at(-1).images, [])

  const form = new FormData()
  form.append('prompt', 'mountain ballad')
  form.append('duration', 'short')
  form.append('vocals', 'vocals')
  form.append('genre', 'folk')
  form.append('image', new Blob([png], { type: 'image/png' }), 'mood.png')
  const multiRes = await fetch(origin + '/v1/audio/generations', {
    method: 'POST',
    headers: { authorization },
    body: form,
  })
  assert.equal(multiRes.status, 200)
  assert.equal(multiRes.headers.get('x-gemini-web-format'), 'wav')
  assert.equal((await multiRes.json()).data[0].format, 'wav')
  assert.equal(musicCalls.at(-1).images.length, 1)
  assert.equal(musicCalls.at(-1).images[0].mediaType, 'image/png')

  await expectFailure(await fetch(origin + '/v1/images/generations', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ model: 'gemini-web-music', prompt: 'x' }),
  }), 400, 'INVALID')

  for (const bad of [
    { prompt: 'x', duration: '15s' },
    { prompt: 'x', vocals: 'none' },
    { prompt: 'x', genre: 'unknown-genre' },
    { prompt: 'x', format: 'ogg' },
    { prompt: 'x', model: 'gemini-web-image' },
    { prompt: 'x', unknown_flag: true },
  ]) {
    const r = await fetch(origin + '/v1/music/generations', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(bad),
    })
    await expectFailure(r, 400, 'INVALID')
  }
})
