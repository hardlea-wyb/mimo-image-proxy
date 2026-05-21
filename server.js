const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// Load .env file if exists
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  const envContent = fs.readFileSync(envPath, 'utf-8');
  envContent.split('\n').forEach(line => {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#')) {
      const [key, ...valueParts] = trimmed.split('=');
      if (key && valueParts.length > 0) {
        let value = valueParts.join('=').trim();
        // Remove surrounding quotes (single or double)
        if ((value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))) {
          value = value.slice(1, -1);
        }
        if (!process.env[key.trim()]) {
          process.env[key.trim()] = value;
        }
      }
    }
  });
}

// Configuration from environment variables
const CONFIG = {
  // Local proxy port
  proxyPort: parseInt(process.env.MIMO_PROXY_PORT || '8082'),

  // Actual mimo API endpoint (where to forward requests)
  mimoApiUrl: process.env.MIMO_API_URL || 'https://api.mimo.com',

  // API key for mimo
  apiKey: process.env.MIMO_API_KEY || process.env.ANTHROPIC_API_KEY || '',

  // Vision model ID (for image description)
  visionModel: process.env.MIMO_VISION_MODEL || 'mimo-v2.5',

  // Text model ID (the model that can't handle images)
  textModel: process.env.MIMO_TEXT_MODEL || 'mimo-v2.5-pro',

  // Request timeout in ms
  timeout: parseInt(process.env.MIMO_PROXY_TIMEOUT || '120000'),

  // Log level: 'debug', 'info', 'warn', 'error'
  logLevel: process.env.MIMO_PROXY_LOG_LEVEL || 'info',
};

const LOG_LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const currentLogLevel = LOG_LEVELS[CONFIG.logLevel] || 1;

function log(level, ...args) {
  if (LOG_LEVELS[level] >= currentLogLevel) {
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] [${level.toUpperCase()}]`, ...args);
  }
}

/**
 * Parse URL for forwarding
 */
function getApiUrl() {
  const url = new URL(CONFIG.mimoApiUrl);
  return {
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port || (url.protocol === 'https:' ? 443 : 80),
    basePath: url.pathname.replace(/\/$/, ''),
  };
}

// Image description cache (key: image hash, value: description)
const imageCache = new Map();
const CACHE_MAX_SIZE = 100; // Maximum cache entries

/**
 * Generate hash for image data (simple hash for caching)
 */
function getImageHash(imageBlock) {
  // Try different data sources
  let data = '';

  if (imageBlock.source?.data) {
    data = imageBlock.source.data;
  } else if (imageBlock.source?.url) {
    data = imageBlock.source.url;
  } else if (imageBlock.url) {
    data = imageBlock.url;
  } else if (imageBlock.content && typeof imageBlock.content === 'string') {
    data = imageBlock.content;
  } else {
    // Fallback: use stringified block (first 2000 chars)
    data = JSON.stringify(imageBlock).substring(0, 2000);
  }

  // Use first 1000 chars + last 1000 chars + length as hash
  const len = data.length;
  const hashInput = data.substring(0, 1000) + len + data.substring(Math.max(0, len - 1000));
  // Simple hash function
  let hash = 0;
  for (let i = 0; i < hashInput.length; i++) {
    const char = hashInput.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash; // Convert to 32-bit integer
  }
  return (hash >>> 0).toString(36); // Convert to unsigned integer
}

/**
 * Get from cache or compute
 */
function getCachedDescription(imageBlock) {
  const hash = getImageHash(imageBlock);
  if (imageCache.has(hash)) {
    log('debug', 'Cache hit for image:', hash);
    return imageCache.get(hash);
  }
  return null;
}

function setCachedDescription(imageBlock, description) {
  const hash = getImageHash(imageBlock);
  // LRU: remove oldest if cache is full
  if (imageCache.size >= CACHE_MAX_SIZE) {
    const firstKey = imageCache.keys().next().value;
    imageCache.delete(firstKey);
  }
  imageCache.set(hash, description);
  log('debug', 'Cached image description:', hash);
}

/**
 * Check if a block is an image block
 * Supports multiple image formats in Anthropic API
 */
function isImageBlock(block) {
  if (!block || typeof block !== 'object') {
    log('debug', 'isImageBlock: block is null/undefined or not object');
    return false;
  }

  log('debug', 'isImageBlock: checking block type:', block.type);

  // Standard image type
  if (block.type === 'image') {
    log('debug', 'isImageBlock: detected as image (standard)');
    return true;
  }

  // Check for image in source.type format
  if (block.type === 'image_source' || block.type === 'image_url') {
    log('debug', 'isImageBlock: detected as image_source/image_url');
    return true;
  }

  // Check for base64 image data in content
  if (block.type === 'content' && block.source?.type === 'image') {
    log('debug', 'isImageBlock: detected as content with image source');
    return true;
  }

  log('debug', 'isImageBlock: not an image block');
  return false;
}

/**
 * Check if a message content array contains image blocks (supports tool_result nesting)
 */
function hasImageContent(content) {
  if (!Array.isArray(content)) return false;

  return content.some(block => {
    // Check top-level image
    if (block.type === 'image') return true;

    // Check inside tool_result for nested images
    if (block.type === 'tool_result' && Array.isArray(block.content)) {
      return block.content.some(subBlock => subBlock.type === 'image');
    }

    return false;
  });
}

/**
 * Extract image data from content blocks
 */
function extractImages(content) {
  return content.filter(block => block.type === 'image');
}

/**
 * Normalize image block to standard format for vision model
 */
function normalizeImageBlock(imageBlock) {
  // If already in standard format with source.data (base64)
  if (imageBlock.source?.data) {
    return {
      type: 'image',
      source: {
        type: 'base64',
        media_type: imageBlock.source.media_type || 'image/png',
        data: imageBlock.source.data
      }
    };
  }

  // If it's a URL-based image
  if (imageBlock.source?.url || imageBlock.url) {
    log('warn', 'URL-based image detected, converting to base64 not supported');
    return imageBlock; // Return as-is, let vision model handle it
  }

  // If content has inline base64
  if (imageBlock.content && typeof imageBlock.content === 'string' && imageBlock.content.startsWith('data:image')) {
    const matches = imageBlock.content.match(/^data:image\/(\w+);base64,(.+)$/);
    if (matches) {
      return {
        type: 'image',
        source: {
          type: 'base64',
          media_type: `image/${matches[1]}`,
          data: matches[2]
        }
      };
    }
  }

  // Return original block
  return imageBlock;
}

/**
 * Call vision model to describe an image
 */
async function describeImage(imageBlock) {
  const apiInfo = getApiUrl();

  // Log original image block for debugging
  log('debug', 'Original image block type:', imageBlock.type);
  log('debug', 'Original image block source type:', imageBlock.source?.type);
  log('debug', 'Has source.data:', !!imageBlock.source?.data);
  log('debug', 'Has source.url:', !!imageBlock.source?.url);

  // Normalize the image block
  const normalizedBlock = normalizeImageBlock(imageBlock);

  const requestBody = JSON.stringify({
    model: CONFIG.visionModel,
    max_tokens: 1024,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'Please describe this image in detail. Focus on any text, code, UI elements, error messages, or other important visual information. Be concise but comprehensive.'
          },
          normalizedBlock
        ]
      }
    ]
  });

  log('debug', 'Calling vision model:', CONFIG.visionModel);
  log('debug', 'Vision request URL:', `${apiInfo.protocol}//${apiInfo.hostname}:${apiInfo.port}${apiInfo.basePath}/v1/messages`);
  log('debug', 'Normalized image block type:', normalizedBlock.type, 'source type:', normalizedBlock.source?.type);

  return new Promise((resolve, reject) => {
    const options = {
      hostname: apiInfo.hostname,
      port: apiInfo.port,
      path: `${apiInfo.basePath}/v1/messages`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': CONFIG.apiKey,
        'Authorization': `Bearer ${CONFIG.apiKey}`,
        'anthropic-version': '2023-06-01',
      },
      timeout: CONFIG.timeout,
    };

    const proto = apiInfo.protocol === 'https:' ? https : http;
    const req = proto.request(options, (res) => {
      log('debug', 'Vision model response status:', res.statusCode);

      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        const encoding = res.headers['content-encoding'];

        let data;
        try {
          if (encoding === 'gzip') {
            data = zlib.gunzipSync(buffer).toString('utf8');
          } else if (encoding === 'deflate') {
            data = zlib.inflateSync(buffer).toString('utf8');
          } else if (encoding === 'br') {
            data = zlib.brotliDecompressSync(buffer).toString('utf8');
          } else {
            data = buffer.toString('utf8');
          }
        } catch (e) {
          data = buffer.toString('utf8');
        }

        log('debug', 'Vision model response:', data.substring(0, 500));

        try {
          const response = JSON.parse(data);
          if (res.statusCode >= 400) {
            log('error', `Vision model returned ${res.statusCode}:`, data);
            resolve('[Image description failed: API error]');
          } else if (response.content && response.content[0]) {
            resolve(response.content[0].text || '[Image description unavailable]');
          } else {
            log('warn', 'Unexpected vision model response:', data.substring(0, 200));
            resolve('[Image description failed]');
          }
        } catch (e) {
          log('error', 'Failed to parse vision response:', e.message, 'Data:', data.substring(0, 200));
          resolve('[Image description failed]');
        }
      });
    });

    req.on('error', (e) => {
      log('error', 'Vision model request failed:', e.message);
      resolve('[Image description request failed]');
    });

    req.on('timeout', () => {
      req.destroy();
      resolve('[Image description timeout]');
    });

    req.write(requestBody);
    req.end();
  });
}

/**
 * Replace image blocks in content with text descriptions (supports tool_result nesting)
 */
async function replaceImagesInContent(content) {
  if (!Array.isArray(content)) return content;

  const newContent = [];
  for (const block of content) {
    if (block.type === 'image') {
      // Process top-level image
      log('info', 'Found image block, processing...');
      let description = getCachedDescription(block);
      if (description) {
        log('info', 'Using cached image description');
      } else {
        log('info', 'Calling vision model for description...');
        description = await describeImage(block);
        setCachedDescription(block, description);
      }
      log('info', 'Image description:', description.substring(0, 100) + '...');
      newContent.push({
        type: 'text',
        text: `[Image: ${description}]`
      });
    } else if (block.type === 'tool_result' && Array.isArray(block.content)) {
      // Recursively process content inside tool_result
      log('info', 'Processing tool_result content...');
      const processedToolContent = await replaceImagesInContent(block.content);
      newContent.push({
        ...block,
        content: processedToolContent
      });
    } else {
      newContent.push(block);
    }
  }
  return newContent;
}

/**
 * Process request body - replace images with text descriptions
 */
async function processRequestBody(body) {
  try {
    const parsed = JSON.parse(body);

    // Check if this is a messages request
    if (!parsed.messages || !Array.isArray(parsed.messages)) {
      return body;
    }

    // Check if any message contains images
    let hasImages = false;
    for (const msg of parsed.messages) {
      if (hasImageContent(msg.content)) {
        hasImages = true;
        break;
      }
    }

    if (!hasImages) {
      // Log content structure for debugging
      for (let i = 0; i < parsed.messages.length; i++) {
        const msg = parsed.messages[i];
        if (Array.isArray(msg.content)) {
          const types = msg.content.map(b => b.type).join(', ');
          log('debug', `Message ${i} content types: [${types}]`);
          // Check for any block that might be an image but wasn't detected
          for (const block of msg.content) {
            if (block.type && block.type !== 'text' && block.type !== 'tool_use' && block.type !== 'tool_result') {
              log('debug', `  Block type "${block.type}" might be image:`, JSON.stringify(block).substring(0, 200));
            }
          }
        }
      }
      log('debug', 'No images found, forwarding request as-is');
      return body;
    }

    log('info', 'Images detected in request, processing...');

    // Replace images in all messages
    for (let i = 0; i < parsed.messages.length; i++) {
      if (hasImageContent(parsed.messages[i].content)) {
        parsed.messages[i].content = await replaceImagesInContent(parsed.messages[i].content);
      }
    }

    // Force use of text model
    parsed.model = CONFIG.textModel;

    log('info', 'Request processed, images replaced with descriptions');
    return JSON.stringify(parsed);
  } catch (e) {
    log('error', 'Failed to process request body:', e.message);
    return body;
  }
}

/**
 * Forward request to actual mimo API
 */
function forwardRequest(method, requestPath, headers, body) {
  const apiInfo = getApiUrl();

  // Clean up headers
  const forwardHeaders = { ...headers };
  delete forwardHeaders['host'];
  forwardHeaders['host'] = apiInfo.hostname;

  // Prevent path duplication (e.g., /v1/v1/messages)
  let fullPath = requestPath;
  if (apiInfo.basePath && requestPath.startsWith(apiInfo.basePath)) {
    // Request path already contains the base path, don't add it again
    fullPath = requestPath;
  } else {
    fullPath = `${apiInfo.basePath}${requestPath}`;
  }

  const fullUrl = `${apiInfo.protocol}//${apiInfo.hostname}:${apiInfo.port}${fullPath}`;
  log('info', 'Forwarding request to:', fullUrl);
  log('debug', 'Base path:', apiInfo.basePath, 'Request path:', requestPath);
  log('debug', 'Request headers:', JSON.stringify(forwardHeaders, null, 2));
  log('debug', 'Request body length:', body ? body.length : 0);

  return new Promise((resolve, reject) => {
    const options = {
      hostname: apiInfo.hostname,
      port: apiInfo.port,
      path: fullPath,
      method: method,
      headers: forwardHeaders,
      timeout: CONFIG.timeout,
    };

    const proto = apiInfo.protocol === 'https:' ? https : http;
    const req = proto.request(options, (res) => {
      log('debug', 'Response status:', res.statusCode);
      log('debug', 'Response headers:', JSON.stringify(res.headers, null, 2));

      // Log error responses with proper decompression
      if (res.statusCode >= 400) {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          const encoding = res.headers['content-encoding'];

          let errorText;
          try {
            if (encoding === 'gzip') {
              errorText = zlib.gunzipSync(buffer).toString('utf8');
            } else if (encoding === 'deflate') {
              errorText = zlib.inflateSync(buffer).toString('utf8');
            } else if (encoding === 'br') {
              errorText = zlib.brotliDecompressSync(buffer).toString('utf8');
            } else {
              errorText = buffer.toString('utf8');
            }
          } catch (e) {
            errorText = buffer.toString('utf8').substring(0, 200);
          }

          log('error', `API returned ${res.statusCode}:`, errorText.substring(0, 500));
        });
      }

      resolve({ statusCode: res.statusCode, headers: res.headers, response: res });
    });

    req.on('error', (e) => {
      log('error', 'Forward request error:', e.message);
      reject(e);
    });
    req.on('timeout', () => {
      log('error', 'Forward request timeout after', CONFIG.timeout, 'ms');
      req.destroy();
      reject(new Error('Request timeout'));
    });

    if (body) {
      req.write(body);
    }
    req.end();
  });
}

/**
 * Main request handler
 */
async function handleRequest(clientReq, clientRes) {
  const method = clientReq.method;
  const path = clientReq.url;

  log('info', `${method} ${path}`);

  // Handle client request errors
  clientReq.on('error', (err) => {
    log('error', 'Client request error:', err.message);
  });

  // Handle CORS preflight requests
  if (method === 'OPTIONS') {
    clientRes.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key, anthropic-version',
    });
    return clientRes.end();
  }

  // Collect request body using Buffer to avoid multi-byte character corruption
  const chunks = [];
  for await (const chunk of clientReq) {
    chunks.push(chunk);
  }
  let body = Buffer.concat(chunks).toString('utf8');

  // Process body if it's a POST/PUT request with content
  let processedBody = body;
  if ((method === 'POST' || method === 'PUT') && body) {
    // Log request body preview for debugging
    try {
      const bodyPreview = JSON.parse(body);
      log('debug', 'Request model:', bodyPreview.model);
      log('debug', 'Request body length:', body.length);
      if (bodyPreview.messages) {
        log('debug', 'Messages count:', bodyPreview.messages.length);
        for (let i = 0; i < bodyPreview.messages.length; i++) {
          const msg = bodyPreview.messages[i];
          log('debug', `  Message ${i} role:`, msg.role);
          log('debug', `  Message ${i} content type:`, typeof msg.content);
          if (Array.isArray(msg.content)) {
            log('debug', `  Message ${i} content blocks:`, msg.content.length);
            const types = msg.content.map(b => b.type || 'unknown').join(', ');
            log('debug', `  Message ${i} content types: [${types}]`);
            // Check for image blocks
            for (let j = 0; j < msg.content.length; j++) {
              const block = msg.content[j];
              if (block.type && block.type !== 'text') {
                log('debug', `    Block ${j} type:`, block.type);
                log('debug', `    Block ${j} keys:`, Object.keys(block).join(', '));
              }
            }
          } else if (typeof msg.content === 'string') {
            log('debug', `  Message ${i} content is string, length:`, msg.content.length);
          }
        }
      }
    } catch (e) {
      log('error', 'Could not parse request body for preview:', e.message);
      log('debug', 'Raw body preview:', body.substring(0, 200));
    }

    processedBody = await processRequestBody(body);
  }

  // Update headers if body was modified
  const forwardHeaders = { ...clientReq.headers };
  if (processedBody !== body) {
    // Body was modified, update Content-Length
    const encoder = new TextEncoder();
    const bodyBytes = encoder.encode(processedBody);
    forwardHeaders['content-length'] = bodyBytes.length.toString();
    log('debug', `Updated Content-Length: ${body.length} -> ${bodyBytes.length}`);
  }

  try {
    // Forward to actual API
    const { statusCode, headers, response } = await forwardRequest(
      method,
      path,
      forwardHeaders,
      processedBody
    );

    // Send response back to client with CORS headers
    const responseHeaders = {
      ...headers,
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key, anthropic-version',
    };

    // Handle compressed responses
    const encoding = headers['content-encoding'];
    clientRes.writeHead(statusCode, responseHeaders);

    // Only decompress if the content is actually compressed
    // Some servers return content-encoding but the content is not actually compressed
    const isCompressed = encoding && (statusCode === 200 || statusCode === 206);

    if (isCompressed && encoding === 'gzip') {
      const gunzip = zlib.createGunzip();
      gunzip.on('error', (err) => {
        log('warn', 'Gunzip error, falling back to raw stream:', err.message);
        response.pipe(clientRes);
      });
      response.pipe(gunzip).pipe(clientRes);
    } else if (isCompressed && encoding === 'deflate') {
      const inflate = zlib.createInflate();
      inflate.on('error', (err) => {
        log('warn', 'Inflate error, falling back to raw stream:', err.message);
        response.pipe(clientRes);
      });
      response.pipe(inflate).pipe(clientRes);
    } else if (isCompressed && encoding === 'br') {
      const brotli = zlib.createBrotliDecompress();
      brotli.on('error', (err) => {
        log('warn', 'Brotli error, falling back to raw stream:', err.message);
        response.pipe(clientRes);
      });
      response.pipe(brotli).pipe(clientRes);
    } else {
      response.pipe(clientRes);
    }

    response.on('end', () => {
      log('debug', `Response ${statusCode} for ${method} ${path}`);
    });

    response.on('error', (e) => {
      log('error', 'Response stream error:', e.message);
    });
  } catch (error) {
    log('error', `Request failed: ${error.message}`);
    log('error', 'Error stack:', error.stack);
    if (!clientRes.headersSent) {
      clientRes.writeHead(502, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key, anthropic-version',
      });
    }
    clientRes.end(JSON.stringify({
      type: 'error',
      error: {
        type: 'proxy_error',
        message: `Proxy error: ${error.message}`
      }
    }));
  }
}

// Create and start server
const server = http.createServer(handleRequest);

server.listen(CONFIG.proxyPort, () => {
  log('info', '===========================================');
  log('info', '  Mimo Image Proxy Server Started');
  log('info', '===========================================');
  log('info', `  Proxy port:     ${CONFIG.proxyPort}`);
  log('info', `  API endpoint:   ${CONFIG.mimoApiUrl}`);
  log('info', `  Vision model:   ${CONFIG.visionModel}`);
  log('info', `  Text model:     ${CONFIG.textModel}`);
  log('info', `  Log level:      ${CONFIG.logLevel}`);
  log('info', '===========================================');
  log('info', '');
  log('info', 'To use this proxy, set:');
  log('info', `  ANTHROPIC_BASE_URL=http://localhost:${CONFIG.proxyPort}`);
  log('info', '');
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    log('error', `Port ${CONFIG.proxyPort} is already in use. Set MIMO_PROXY_PORT to use a different port.`);
  } else {
    log('error', 'Server error:', error.message);
  }
  process.exit(1);
});
