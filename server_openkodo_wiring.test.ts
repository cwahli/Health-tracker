import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const server = readFileSync(resolve(__dirname, './server.ts'), 'utf8');
const route = readFileSync(resolve(__dirname, './server_routes_food_analyze.ts'), 'utf8');

describe('Contract #934 follow-up — opt-in OpenKodo vision + streaming wiring', () => {
  it('reads OPENKODO_API_KEY at runtime and defaults to the OpenKodo base URL', () => {
    expect(server).toMatch(/normalizedModelId\.includes\("openkodo\/"\)/);
    expect(server).toMatch(/firstEnvValue\(\['OPENKODO_API_KEY'\]\)/);
    expect(server).toMatch(/https:\/\/api\.openkodo\.dev\/v1/);
  });

  it('uses OpenAI-compatible chat completions with stream, disabled thinking and image data URLs', () => {
    expect(server).toMatch(/\$\{okBase\}\/chat\/completions/);
    expect(server).toMatch(/thinking:\s*\{\s*type:\s*"disabled"\s*\}/);
    expect(server).toMatch(/stream:\s*Boolean\(onStream\)/);
    expect(server).toMatch(/type:\s*"image_url",\s*image_url:\s*\{\s*url:\s*`data:\$\{img\.mimeType\};base64,\$\{img\.data\}`/);
  });

  it('falls back to gemini-3.5-flash-lite when the key is absent or OpenKodo returns 429', () => {
    expect(server).toMatch(/fallbackToGemini\('OPENKODO_API_KEY not configured'\)/);
    expect(server).toMatch(/return status === 429/);
    expect(server).toMatch(/rawModelStr = 'gemini-3\.5-flash-lite'/);
    expect(server).toMatch(/normalizedModelId = rawModelStr/);
  });

  it('never logs the OpenKodo API key', () => {
    expect(server).not.toMatch(/console\.(log|error|warn)\([^\n]*(okKey|OPENKODO_API_KEY)/);
    expect(server).not.toMatch(/logOpenKodo[^\n]*(okKey|Authorization)/);
  });

  it('defaults OpenKodo to one-call streaming only with a key, keeping Gemini two-pass default', () => {
    expect(route).toMatch(/openKodoSelected/);
    expect(route).toMatch(/cleanEnvValue\(process\.env\.OPENKODO_API_KEY\)/);
    expect(route).toMatch(/openKodoSingleCall/);
    expect(route).toMatch(/body\.twoPass === false/);
  });
});
