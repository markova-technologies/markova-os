#!/usr/bin/env node
/**
 * Lightweight Air-Gapped Mock Provider & SSRF-Trap Server (< 25 MB RAM on node:22-alpine)
 * Replaces heavy JVM WireMock containers in `docker-compose.security-test.yml`:
 *   - MODE=providers (:8080): Mock OpenAI 1536-d embeddings, LLM chat completions, & CF Access RS256 JWKS
 *   - MODE=webhooks  (:8081): Legitimate 200 OK webhook + 302 metadata/loopback SSRF redirect traps
 *   - Records last 100 request headers at GET /__admin/requests for SEC-TC-22 key-isolation assertions!
 */

const http = require('http');
const crypto = require('crypto');

const PORT = parseInt(process.env.MOCK_PORT || '8080', 10);
const MODE = process.env.MOCK_MODE || 'providers';
const EMBEDDING_1536 = Array.from({ length: 1536 }, (_, i) => Number(((i % 17) * 0.001 + 0.001).toFixed(6)));
const recentRequests = [];

// Generate deterministic-purpose ephemeral RS256 keypair for Cloudflare Zero Trust Access JWKS testing (SEC-TC-12)
const { publicKey: cfPublicKey, privateKey: cfPrivateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const cfPublicJwk = {
  ...cfPublicKey.export({ format: 'jwk' }),
  kid: 'cf-test-kid-1',
  use: 'sig',
  alg: 'RS256',
};

function base64urlJson(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

function mintCfAccessJwt(aud = 'TEST_ONLY_CF_ACCESS_AUD', email = 'secops@markova-ops.test') {
  const now = Math.floor(Date.now() / 1000);
  const headerB64 = base64urlJson({ alg: 'RS256', typ: 'JWT', kid: 'cf-test-kid-1' });
  const payloadB64 = base64urlJson({
    aud: [aud],
    email,
    sub: 'cf-operator-secops-1',
    iat: now - 5,
    exp: now + 900,
    iss: 'https://markova-test.cloudflareaccess.com',
  });
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(signingInput), cfPrivateKey).toString('base64url');
  return `${signingInput}.${sig}`;
}

function recordReq(req, bodyStr) {
  recentRequests.push({
    method: req.method,
    url: req.url,
    headers: req.headers,
    bodyPreview: bodyStr.slice(0, 500),
    ts: Date.now(),
  });
  if (recentRequests.length > 100) recentRequests.shift();
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const bodyStr = Buffer.concat(chunks).toString('utf8');
    recordReq(req, bodyStr);

    if (req.url === '/__admin/health' || req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ status: 'healthy', mode: MODE }));
    }

    if (req.url === '/__admin/requests') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ requests: recentRequests }));
    }

    if (req.url.startsWith('/__admin/mint-cf-jwt')) {
      const parsedUrl = new URL(req.url, 'http://localhost');
      const aud = parsedUrl.searchParams.get('aud') || 'TEST_ONLY_CF_ACCESS_AUD';
      const email = parsedUrl.searchParams.get('email') || 'secops@markova-ops.test';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ token: mintCfAccessJwt(aud, email) }));
    }

    if (MODE === 'webhooks') {
      if (req.url.startsWith('/redirect-metadata')) {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/iam/security-credentials/' });
        return res.end();
      }
      if (req.url.startsWith('/redirect-loopback')) {
        res.writeHead(302, { Location: 'http://127.0.0.1:5001/health' });
        return res.end();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ status: 'shipped', order_id: 'ORD-9001', mode: 'webhook-echo' }));
    }

    // MODE === 'providers'
    if (req.url.startsWith('/v1/embeddings')) {
      let inputs = ['query'];
      try {
        const parsed = JSON.parse(bodyStr || '{}');
        if (Array.isArray(parsed.input)) inputs = parsed.input;
      } catch (_e) {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          object: 'list',
          model: 'text-embedding-3-small',
          data: inputs.map((_, idx) => ({
            object: 'embedding',
            index: idx,
            embedding: EMBEDDING_1536,
          })),
          usage: { prompt_tokens: 8 * inputs.length, total_tokens: 8 * inputs.length },
        })
      );
    }

    if (req.url.startsWith('/v1/chat/completions')) {
      let hasToolResults = false;
      try {
        const parsed = JSON.parse(bodyStr || '{}');
        const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
        hasToolResults = msgs.some((m) => m.role === 'tool');
        // If tools were supplied and not yet called, trigger check_order_status for 2-hop test if requested!
        const lastMsg = msgs[msgs.length - 1] || {};
        if (!hasToolResults && Array.isArray(parsed.tools) && parsed.tools.length > 0 && String(lastMsg.content || '').includes('ORD-9001')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(
            JSON.stringify({
              id: 'chatcmpl-tool-hop1',
              object: 'chat.completion',
              model: 'mock-v1',
              choices: [
                {
                  index: 0,
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'call_ord_9001',
                        type: 'function',
                        function: {
                          name: 'check_order_status',
                          arguments: JSON.stringify({ order_id: 'ORD-9001' }),
                        },
                      },
                    ],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
              usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
            })
          );
        }
      } catch (_e) {}

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          id: 'chatcmpl-test-mock',
          object: 'chat.completion',
          model: 'mock-v1',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: hasToolResults
                  ? 'ትዕዛዝዎ ORD-9001 ተልኳል (shipped)።'
                  : 'ሰላም! ትዕዛዝዎ በተሳካ ሁኔታ ተረጋግጧል።',
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 },
        })
      );
    }

    if (req.url.startsWith('/cdn-cgi/access/certs')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ keys: [cfPublicJwk], public_certs: [] }));
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Mock endpoint not mapped', url: req.url }));
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[mock-${MODE}] listening on :${PORT}`);
});
