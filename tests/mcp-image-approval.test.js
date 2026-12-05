import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
// Runs on a temporary copy so the real data/ (config, images) is never touched.
const temp = fs.mkdtempSync(path.resolve('.test-mcp-'));
fs.cpSync(path.resolve('src'), path.join(temp, 'src'), { recursive: true });
fs.cpSync(path.resolve('mcp'), path.join(temp, 'mcp'), { recursive: true });
fs.writeFileSync(path.join(temp, 'package.json'), '{"type":"module"}');
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));
const { analyzeImage, deleteImage } = await import(pathToFileURL(path.join(temp, 'src/utils/imageArchive.js')).href);

const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR3kAAAAASUVORK5CYII=';
test('MCP denies reinspection when elicitation is unavailable, rejected, or dismissed', async () => {
  const image = await analyzeImage({ name: 'mcp-test.png', dataUrl }, async () => 'Original description');
  const clients = [];
  try {
    for (const action of ['unsupported', 'decline', 'accept-false']) {
      const caps = action === 'unsupported' ? {} : { elicitation: { form: {} } };
      const client = new Client({ name: 'test', version: '1.0.0' }, { capabilities: caps });
      clients.push(client);
      let seen = '';
      if (action !== 'unsupported') client.setRequestHandler(ElicitRequestSchema, async request => {
        seen = request.params.message;
        return action === 'decline' ? { action: 'decline' } : { action: 'accept', content: { approve: false } };
      });
      const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(temp, 'mcp/server.js')], cwd: temp });
      await client.connect(transport);
      const result = await client.callTool({ name: 'inspect_image', arguments: { imageId: image.imageId, question: 'What is the button label?', reason: 'The label was omitted.' } });
      assert.equal(result.isError, true, JSON.stringify(result));
      assert.match(result.content[0].text, /not re-sent/i);
      if (action !== 'unsupported') { assert.match(seen, /What is the button label/); assert.match(seen, /label was omitted/); }
      await client.close();
    }
  } finally {
    for (const client of clients) await client.close().catch(() => {});
    deleteImage(image.imageId);
  }
});
