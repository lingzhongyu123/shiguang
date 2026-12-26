"""Preview only complete JSON string characters; never expose model reasoning."""
import json
import asyncio


def _body_start(text, field='polished'):
    """Walk complete top-level fields, never match nested keys or quoted examples."""
    decoder = json.JSONDecoder()
    pos = len(text) - len(text.lstrip())
    if text[pos:pos+1] != '{':
        return None
    pos += 1
    try:
        while True:
            while pos < len(text) and text[pos].isspace(): pos += 1
            key, pos = decoder.raw_decode(text, pos)
            if not isinstance(key, str): return None
            while pos < len(text) and text[pos].isspace(): pos += 1
            if text[pos:pos+1] != ':': return None
            pos += 1
            while pos < len(text) and text[pos].isspace(): pos += 1
            if key == field:
                return pos + 1 if text[pos:pos+1] == '"' else None
            _, pos = decoder.raw_decode(text, pos)
            while pos < len(text) and text[pos].isspace(): pos += 1
            if text[pos:pos+1] != ',': return None
            pos += 1
    except ValueError:
        return None


def string_field_preview(text, field='polished'):
    start = _body_start(text, field=field)
    if start is None:
        return ''
    i = start
    while i < len(text):
        if text[i] == '"':
            return json.loads('"' + text[start:i] + '"')
        if text[i] == '\\':
            size = 6 if text[i:i+2] == '\\u' else 2
            if i + size > len(text):
                break
            i += size
        else:
            i += 1
    try:
        return json.loads('"' + text[start:i] + '"')
    except ValueError:
        return ''


def polished_preview(text):
    return string_field_preview(text, 'polished')


async def collect_response(client, url, body, headers, callback, metrics, preview_field='polished'):
    import time
    started = time.monotonic()
    content = ''
    finish = None
    complete = False
    last_preview = ''
    async with client.stream('POST', url, json={**body, 'stream': True, 'stream_options': {'include_usage': True}}, headers=headers) as response:
        if response.status_code >= 400:
            await response.aread()
            return response
        async for line in response.aiter_lines():
            if not line.startswith('data:'):
                continue
            value = line[5:].strip()
            if value == '[DONE]':
                complete = True
                break
            if not value:
                continue
            chunk = json.loads(value)
            if chunk.get('error'):
                raise ValueError('Provider stream error')
            if chunk.get('usage'):
                metrics['usage'] = chunk['usage']
            choices = chunk.get('choices') or []
            if not choices:
                continue
            choice = choices[0]
            token = choice.get('delta', {}).get('content') or ''
            if token:
                metrics.setdefault('first_content_seconds', round(time.monotonic()-started, 3))
                content += token
                preview = string_field_preview(content, preview_field)
                if preview and preview != last_preview:
                    # Database preview writes must not block cancellation of the model call.
                    await asyncio.to_thread(callback, preview)
                    last_preview = preview
            if choice.get('finish_reason'):
                finish = choice['finish_reason']
    if not complete or finish not in ('stop', 'length'):
        raise ValueError('Incomplete model stream')
    import httpx
    return httpx.Response(200, json={'choices': [{'message': {'content': content}, 'finish_reason': finish}]})


async def collect_text_stream(client, url, body, headers, callback, metrics):
    """直接流式转发自然语言 Markdown 回复（只转发正文 content，不泄露推理链 reasoning_content）。"""
    import time
    started = time.monotonic()
    content = ''
    finish = None
    complete = False
    async with client.stream('POST', url, json={**body, 'stream': True, 'stream_options': {'include_usage': True}}, headers=headers) as response:
        if response.status_code >= 400:
            await response.aread()
            return response
        async for line in response.aiter_lines():
            if not line.startswith('data:'):
                continue
            value = line[5:].strip()
            if value == '[DONE]':
                complete = True
                break
            if not value:
                continue
            chunk = json.loads(value)
            if chunk.get('error'):
                raise ValueError('Provider stream error')
            if chunk.get('usage'):
                metrics['usage'] = chunk['usage']
            choices = chunk.get('choices') or []
            if not choices:
                continue
            choice = choices[0]
            token = choice.get('delta', {}).get('content') or ''
            if token:
                metrics.setdefault('first_content_seconds', round(time.monotonic() - started, 3))
                content += token
                if callback is not None:
                    await asyncio.to_thread(callback, content)
            if choice.get('finish_reason'):
                finish = choice['finish_reason']
    if not complete or finish not in ('stop', 'length'):
        raise ValueError('Incomplete model stream')
    import httpx
    return httpx.Response(200, json={'choices': [{'message': {'content': content}, 'finish_reason': finish}]})
