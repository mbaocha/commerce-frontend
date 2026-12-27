"""Offline stand-in for Core's reply wording model, for paired tests.

usage: python coreRenderStandIn.py <paired runner> <core src> [runner arguments...]
Runs the runner unchanged, but Core's rendering call is answered here with the `render` text that
P4_SCRIPT holds for the turn whose text the call carries. Any other call gets an error, so Core sends
its fallback. Without this wrapper the call has no network to reach and ends in the same fallback.
RENDER_LOG, when set, records each request."""
import json
import os
import runpy
import sys

runner, src = sys.argv[1], os.path.abspath(sys.argv[2])
sys.path.insert(0, src)
import httpx2  # noqa: E402
from nlu.stages.shared import openrouter  # noqa: E402


def handle(request):
    body = json.loads(request.content)
    if os.environ.get('RENDER_LOG'):
        with open(os.environ['RENDER_LOG'], 'a') as out:
            out.write(json.dumps(body) + '\n')
    with open(os.environ['P4_SCRIPT']) as source:
        script = json.load(source)
    asked = json.dumps(body['messages'])
    text = next((turn['render'] for said, turn in script.items()
                 if 'render' in turn and json.dumps(said)[1:-1] in asked), None)
    if text is None:
        return httpx2.Response(500, json={'type': 'error', 'error': {'type': 'api_error', 'message': 'unscripted'}})
    if 'output_config' in body:  # the handler reply is structured
        text = json.dumps({'text': text, 'selected_entities': [], 'metadata': {}})
    return httpx2.Response(200, json={
        'type': 'message', 'role': 'assistant', 'model': body['model'], 'stop_reason': 'end_turn',
        'content': [{'type': 'text', 'text': text}], 'usage': {'input_tokens': 1, 'output_tokens': 1}})


openrouter.ClaudeMessages.transport = httpx2.MockTransport(handle)
sys.argv = [runner, *sys.argv[2:]]
runpy.run_path(runner, run_name='__main__')
